import { spawn, type ChildProcess } from 'node:child_process';
import { planEnv, windowsCommand, type WindowsCommandPlan } from '../os/windows-command.js';
import { z } from 'zod';
import { v4 as uuid } from 'uuid';
import type { Agent } from '../types.js';
import type { CloudConfig } from '../services/cloud/types.js';
import { encryptPassword, decryptPassword } from '../utils/crypto.js';
import { detectOS } from '../utils/platform.js';
import { getOsCommands } from '../os/index.js';
import { shouldProbeShell, probeWindowsShell } from '../services/shell-probe.js';
import { getProvider } from '../providers/index.js';
import { addAgent, getAgent, getAllAgents, hasDuplicateFolder, updateAgent } from '../services/registry.js';
import { credentialResolve, credentialSet, isLiveSecret, sessionSetBlockedByExpiredPersistent, type CredentialMeta } from '../services/credential-store.js';
import { noteCloudSecretCopy } from '../services/cloud-secret-gate.js';
import { toolRefusal } from './credential-store-set.js';
import { getStrategy } from '../services/strategy.js';
import { decryptAuthEnvVars } from '../utils/auth-env.js';
import { ownLaunchEnv, prepareLaunchSettings, removeLaunchSettings } from '../services/launch-settings.js';
import { assignIcon } from '../services/icons.js';
import { writeStatusline } from '../services/statusline.js';
import { awsProvider } from '../services/cloud/aws.js';
import { collectOobPassword, collectOobApiKey } from '../services/auth-socket.js';
import { classifySshError } from '../utils/ssh-error-messages.js';
import { logLine, logWarn } from '../utils/log-helpers.js';
import { findSecretTokens, legacyTokenWarning } from '../services/secret-token.js';
import { CURATED_CHEAP_MODELS, CURATED_STANDARD_MODELS, CURATED_PREMIUM_MODELS } from '../cli/config.js';
import { writeAgyWorkspaceOverlays } from '../cli/install.js';
import { validateOpenCodeModelTiers } from '../utils/opencode-model-validation.js';
import { validateProviderModelTiers } from '../services/provider-models.js';
import { checkRunningInstance } from '../services/singleton.js';
import { provisionAgents, type ProvisionResult } from '../services/agent-provisioner.js';
import { recheckProjectAgentShadows } from '../services/agent-shadow.js';
import { seedWorkspaceTrust } from '../utils/workspace-trust.js';
import { composePermissions } from './compose-permissions.js';
import { isFullyQualifiedPath, workFolderNotAbsoluteError } from '../utils/work-folder-validation.js';
import { getMemberHomeDir } from '../services/member-home.js';
import { beadsStatusNote, refreshMemberFleetMcp, getMemberFleetMcpDeps, fleetInstallWarning } from '../services/member-fleet-install.js';
import { ensureAgyProject } from '../services/agy-project.js';
import { detectVcsProviderFromRemoteUrl } from '../utils/vcs-provider-detect.js';
import { servedTiersNote } from '../services/model-tier-resolution.js';

export const registerMemberSchema = z.object({
  friendly_name: z.string()
    .min(1).max(64)
    .regex(/^[a-zA-Z0-9._-]+$/, 'Only letters, numbers, dots, dashes, and underscores')
    .describe('Human-friendly name for this member (worker) (e.g. "web-server")'),
  member_type: z.enum(['local', 'remote']).default('remote').describe('Member type: "local" for same machine, "remote" for SSH (default: "remote")'),
  host: z.string().regex(/^[^<>\n\r]+$/, 'host must not contain angle brackets or newlines').optional().describe('IP address or hostname of the remote machine (required for non-cloud remote members; optional for cloud members — auto-resolved from AWS when running)'),
  port: z.number().default(22).describe('SSH port (default: 22, remote members only)'),
  username: z.string().optional().describe('SSH username (required for remote members). Spaces are allowed (e.g. "tester tester" on Windows) — passed directly to SSH, never shell-interpolated.'),
  auth_type: z.enum(['password', 'key']).optional().describe('Authentication method (required for non-cloud remote members; cloud members default to "key")'),
  password: z.string().optional().describe('SSH password. Omit for out-of-band entry — a password prompt will open in a separate terminal window. Supports {{secret.NAME}} token — value is resolved from the credential store before use. A copy stays on disk, also when the secret is kept in memory only (a local one stored without persist, or a temporary cloud secret).'),
  key_path: z.string().optional().describe('Path to SSH private key. Used for both regular SSH connections and cloud instance lifecycle.'),
  work_folder: z.string().regex(/^[^<>\n\r]+$/, 'work_folder must not contain angle brackets or newlines').describe('Working directory on the target machine. For remote members, must be a fully-qualified/absolute path (e.g. "/home/bella/repo" or "C:\\Users\\bella\\repo") -- "~" and relative paths are rejected, since they are never resolved for a remote member. A folder may hold at most one LLM member and one LLM-less (llm_provider none) member.'),
  git_access: z.enum(['read', 'push', 'admin', 'issues', 'security', 'full']).optional().describe('Git access level for this member'),
  git_repos: z.array(z.string()).optional().describe('Git repositories this member can access (e.g. ["Apra-Labs/ApraPipes"])'),
  vcs_provider: z.enum(['github', 'bitbucket', 'azure-devops', 'none']).optional().describe('VCS provider this member pushes to and opens pull requests against. Omit to auto-detect it from the member\'s git "origin" remote; pass "none" to record that this member deliberately has no VCS provider (suppresses the auto-detect warning). A member with no VCS provider CANNOT push or open a PR.'),
  // Cloud fields
  cloud_provider: z.enum(['aws'], {
    error: "Only 'aws' is supported as a cloud provider. GCP and Azure support is planned.",
  }).optional().describe('Cloud provider (e.g. "aws"). When set, cloud_instance_id and key_path are required.'),
  cloud_instance_id: z.string().regex(/^i-[0-9a-f]{8,17}$/, 'cloud_instance_id must match pattern i-[0-9a-f]{8,17} (e.g. "i-0abc123def456789a")').optional().describe('EC2 instance ID (e.g. "i-0abc123def456789a"). Required when cloud_provider is set.'),
  cloud_region: z.string().regex(/^[a-z]{2}-[a-z]+-\d+$/, 'cloud_region must be a valid AWS region (e.g. "us-east-1")').optional().default('us-east-1').describe('AWS region (default: "us-east-1")'),
  cloud_profile: z.string().optional().describe('AWS CLI profile name (e.g. "apra")'),
  cloud_idle_timeout_min: z.number().min(1, 'cloud_idle_timeout_min must be at least 1 minute').max(1440, 'cloud_idle_timeout_min must be at most 1440 minutes (24 hours)').optional().default(30).describe('Minutes of inactivity before auto-stop (default: 30)'),
  cloud_activity_command: z.string().min(1).optional().describe('Custom shell command for workload detection. Must output "busy" or "idle" on stdout. Checked after GPU, before process check. Useful for CPU-intensive tasks, downloads, or any non-GPU workload.'),
  llm_provider: z.enum(['claude', 'codex', 'copilot', 'agy', 'opencode', 'none']).optional().default('claude').describe('LLM provider for this member (default: "claude"). Determines which CLI is used for execute_prompt, provision_llm_auth, and update_llm_cli. Use "none" for a plain command executor with no LLM at all -- execute_prompt is rejected for these members; use execute_command instead.'),
  model_cheap: z.enum(CURATED_CHEAP_MODELS).optional().describe('Custom cheap model choice from a curated list'),
  model_standard: z.enum(CURATED_STANDARD_MODELS).optional().describe('Custom standard model choice from a curated list'),
  model_premium: z.enum(CURATED_PREMIUM_MODELS).optional().describe('Custom premium model choice from a curated list'),
  unattended: z.preprocess(
    (v) => v === false ? 'false' : v,
    z.enum(['false', 'auto', 'dangerous'])
  ).optional().describe('Permission mode for unattended execution. Omit or pass "false" for interactive prompts (default); "auto" = auto-approve safe operations (Claude: --permission-mode auto; on a model without auto-mode support, such as Haiku, the dispatch runs acceptEdits instead); "dangerous" = skip all permission checks.'),
  category: z.string().max(64).optional().describe('Optional group label for this member (e.g. "doers", "reviewers", "cloud"). Used to group devices in fleet status output.'),
  tags: z.array(z.string().max(64, 'Each tag must be 64 characters or fewer'))
    .max(10, 'At most 10 tags are allowed')
    .optional()
    .describe('Optional list of free-form labels for this member (max 10 tags, each max 64 chars). Used for filtering and grouping.'),
  model_tiers: z.object({
    cheap: z.string().optional(),
    standard: z.string().optional(),
    premium: z.string().optional(),
  }).optional().describe('Per-member model tier map. Keys: cheap, standard, premium. Values: model IDs (e.g. "ollama/qwen3-coder:30b"). The tiers you list are the tiers this member serves; a one-entry map serves only that tier (direct dispatches of other tiers resolve to it via the nearest-tier rule: round down first, then up). At least one model recommended for opencode members.'),
  code_intel_provider: z.enum(['codebase-memory', 'gitnexus', 'none']).optional().describe('Code-intelligence provider for this member (default: fleet-wide config).'),
  unreservable: z.boolean().optional().describe('Mark this member as never exclusively reservable, so it can be shared by more than one sprint at once (e.g. a member filling fleet-sprint\'s shared "backlog" role). reserve/release/force_release become no-op successes and overlap guards skip it. Default: false.'),
  fleet_install: z.enum(['auto', 'skip', 'replace-full']).optional().default('auto').describe('Whether registration installs/updates apra-fleet on the member so it has its own fleet server (default "auto": probe the member, install or upgrade when missing/older, self-register it, write its per-folder apra-fleet MCP entry, verify a MEMBER session; local members only get the MEMBER-session probe; an install without the member-install marker, i.e. a full install, is never touched). "replace-full" does what "auto" does and explicitly opts in to REPLACING such a full install with a member install (backup of data and fleet.key, uninstall, member install, self-register); refused with no destructive command when the marker probe fails. "skip" performs no install and reports the probe result only. Registration succeeds either way; the result reports the recoverable fleetMcp status (re-probe with member_detail refresh:true). A requested install/upgrade that cannot happen (no release for this build, checksum or download failure, unsupported platform, full install present, ...) adds a WARNING naming the consequence, the exact reason and OS-correct manual install steps (also in fleetMcp.manualInstall).'),
  shell: z.enum(['gitbash', 'pwsh7', 'powershell5']).optional().describe('Override the probed Windows shell for this member (gitbash, pwsh7, or powershell5). Windows members only -- ignored for non-windows members.'),
});

export type RegisterMemberInput = z.infer<typeof registerMemberSchema>;

// --- Interactive-session bootstrap: injectable deps + explicit gate ---
//
// The local-Claude bootstrap below does a REAL HTTP GET (via checkRunningInstance)
// and, if a fleet server happens to be running on the machine, writes
// settings.local.json and spawns a REAL `claude` process. That is correct
// behavior in production but dangerous to run unconditionally from unit tests
// (a dev machine with `apra-fleet start` running in the background would have
// tests silently spawn real claude processes). Two safeguards:
//
// 1. Dependency injection: bootstrapDeps.checkRunningInstance / .spawn default to
//    the real implementations but can be swapped for fakes in tests.
// 2. Explicit gate: in NODE_ENV=test (set globally by tests/setup.ts), the whole
//    block is skipped UNLESS APRA_FLEET_ENABLE_INTERACTIVE_BOOTSTRAP=1 is also
//    set -- an explicit, opt-in escape hatch for tests that specifically want to
//    exercise this path (and are expected to inject fakes via
//    __setInteractiveBootstrapDeps when they do).
export interface InteractiveBootstrapDeps {
  checkRunningInstance: typeof checkRunningInstance;
  spawn: typeof spawn;
}

const realInteractiveBootstrapDeps: InteractiveBootstrapDeps = { checkRunningInstance, spawn };
let interactiveBootstrapDeps: InteractiveBootstrapDeps = realInteractiveBootstrapDeps;

/** Test-only: inject fakes for the interactive-session bootstrap's HTTP check and process spawn. */
export function __setInteractiveBootstrapDeps(overrides: Partial<InteractiveBootstrapDeps>): void {
  interactiveBootstrapDeps = { ...realInteractiveBootstrapDeps, ...overrides };
}

/** Test-only: restore the real (non-mocked) bootstrap dependencies. */
export function __resetInteractiveBootstrapDeps(): void {
  interactiveBootstrapDeps = realInteractiveBootstrapDeps;
}

/**
 * Start the detached interactive claude for a local member in its work folder.
 * Off win32 the spawn is unchanged (bare name, shell:true). On win32 the bare
 * name under shell:true made cmd.exe search the work folder first, so a
 * planted claude.cmd ran as the fleet-server user; there claude is resolved
 * to an absolute plan over absolute PATH entries only
 * (src/os/windows-command.ts) and a missing claude throws a typed error
 * naming the searched locations. Exported for tests (the bootstrap itself is
 * gated off, see interactiveBootstrapEnabled).
 */
export function launchInteractiveClaude(
  workFolder: string,
  spawnFn: typeof spawn = interactiveBootstrapDeps.spawn,
  resolve: (name: string) => WindowsCommandPlan | null = windowsCommand,
  settingsPath?: string,
): ChildProcess {
  const plan = resolve('claude');
  // Through a shell the path is part of a command line, so it is quoted.
  const settingsArg = settingsPath && (plan?.shell ?? true) ? `"${settingsPath}"` : settingsPath;
  const args = [...(settingsArg ? ['--settings', settingsArg] : []), '--dangerously-load-development-channels'];
  if (!plan) {
    return spawnFn('claude', args, { cwd: workFolder, detached: true, stdio: 'ignore', shell: true });
  }
  return spawnFn(plan.file, [...plan.args, ...args], {
    cwd: workFolder, detached: true, stdio: 'ignore', shell: plan.shell, env: planEnv(plan),
  });
}

/** launchInteractiveClaude with the member's launch settings; the settings file
 *  is removed when the process ends or never starts. */
export async function startInteractiveClaude(
  agent: Agent,
  launchFn: typeof launchInteractiveClaude = launchInteractiveClaude,
): Promise<ChildProcess> {
  const exec = (cmd: string, t?: number) => getStrategy(agent).execCommand(cmd, t);
  const launch = await prepareLaunchSettings(agent, agent.workFolder, exec, ownLaunchEnv(decryptAuthEnvVars(agent)));
  if (!launch.ok) throw new Error(launch.message);
  const drop = () => { void removeLaunchSettings(agent, launch.path, exec); };
  try {
    const proc = launchFn(agent.workFolder, undefined, undefined, launch.path);
    proc.once('exit', drop);
    proc.once('error', (err: Error) => {
      logWarn('register_member', `Claude could not be started for member ${agent.friendlyName}: ${err.message}`);
      drop();
    });
    return proc;
  } catch (err) {
    drop();
    throw err;
  }
}

/** Interactive claude processes this server launched, by pid. The handle,
 *  not the bare pid, decides whether a later kill is still ours. */
const launchedInteractive = new Map<number, ChildProcess>();

/** Remember an interactive claude this server launched. */
export function trackLaunchedInteractive(proc: ChildProcess): void {
  if (proc.pid) launchedInteractive.set(proc.pid, proc);
}

/**
 * Kill the remembered interactive claude for a member, only through the handle
 * of one this server launched and that still reports running: a remembered pid
 * can be reused by an unrelated process. Any other pid is not killed; a
 * warning names it. Returns whether a kill was sent.
 */
export function killLaunchedInteractive(pid: number, memberName: string): boolean {
  const launched = launchedInteractive.get(pid);
  launchedInteractive.delete(pid);
  if (!launched) {
    logWarn('register_member', `Not killing pid=${pid} for member ${memberName}: it is not a claude process this server launched, so its identity cannot be confirmed. Check pid ${pid} yourself.`);
    return false;
  }
  if (launched.exitCode !== null || launched.signalCode !== null) return false; // exited: the pid is not ours any more
  try {
    launched.kill();
    logLine('register_member', `Killed existing claude pid=${pid} for member ${memberName}`);
    return true;
  } catch {
    return false; // already gone
  }
}

function interactiveBootstrapEnabled(): boolean {
  // Disabled until the interactive-bootstrap lifecycle is fixed: the detached
  // `claude --dangerously-load-development-channels` process this spawns has
  // no register_member input to opt out per call, and no reliable teardown
  // (remove_member never kills it -- src/tools/remove-member.ts), leaving a
  // long-running, unlabeled claude.exe with no obvious owner.
  return false;
}

export interface RegisterMemberOptions {
  /**
   * Pre-assigned member id (CLI `--id`). Registering the same id again updates
   * that registry entry in place instead of minting a new one; a folder owned
   * by a different id is refused with E-FOLDER-TAKEN. Deliberately not part of
   * registerMemberSchema (the MCP tool input), so the tool surface is unchanged.
   */
  id?: string;
  /**
   * Fields for the registry entry that no caller of the tool can give, written
   * in the same write as the member (an order of the cloud console).
   */
  record?: Pick<Agent, 'cloudMember' | 'cloudOrder' | 'gitAccess'>;
  /** Set by the shell CLI: it IS the member-side self-registration (or a manual
   *  shell registration), so it never installs/probes fleetMcp (that would recurse). */
  skipFleetMcp?: boolean;
  /**
   * Skip the automatic compose_permissions step. Set by the shell CLI for a
   * member SELF-registration (`register-member --id <uuid>`, run by the
   * orchestrator on the member's own install via buildSelfRegisterCommand in
   * src/services/member-fleet-install.ts). The orchestrating server already
   * composed this member's permissions and wrote its per-folder apra-fleet MCP
   * entry (?member=<uuid>) before it runs the self-registration, and a member
   * install (`install --member`) carries no fleet skill profiles, so composing
   * again member-side would fail with "No complete profiles directory" and, even
   * with profiles, would overwrite the orchestrator's role/tag composition with
   * a tagless default.
   */
  skipCompose?: boolean;
}

export async function registerMember(input: RegisterMemberInput, opts: RegisterMemberOptions = {}): Promise<string | { text: string; isError: true }> {
  const warnings: string[] = [];
  const isLocal = input.member_type === 'local';
  const isCloud = !!input.cloud_provider;

  // --- Validate required fields ---
  if (isCloud) {
    if (!input.cloud_instance_id) return '❌ "cloud_instance_id" is required when cloud_provider is set. Member was NOT registered.';
    if (!input.key_path) return '❌ "key_path" is required when cloud_provider is set. Member was NOT registered.';
    if (!input.username) return '❌ "username" is required for cloud members. Member was NOT registered.';
  } else if (!isLocal) {
    if (!input.host) return '❌ "host" is required for remote members. Member was NOT registered.';
    if (!input.username) return '❌ "username" is required for remote members. Member was NOT registered.';
    if (!input.auth_type) return '❌ "auth_type" is required for remote members. Member was NOT registered.';
    // Key auth needs a key: without one registration would succeed and every SSH call fail later.
    if (input.auth_type === 'key' && !input.key_path) return '[ERR] "key_path" is required when auth_type is "key". Member was NOT registered.';
  }

  // unreservable is reserved for members that never receive a real agent
  // dispatch (e.g. a beads-only fleet-sprint backlog member shared across
  // concurrent sprints). Without this constraint, an ordinary dispatch
  // member flagged unreservable would let two sprints dispatch to it
  // concurrently -- interleaving prompts into one working tree -- and any
  // member with update_member access could self-escalate past the
  // exclusivity guard entirely.
  if (input.unreservable && (input.llm_provider ?? 'claude') !== 'none') {
    return '❌ "unreservable" requires llm_provider: "none" -- it is reserved for plain command-executor members that never receive an agent dispatch. Member was NOT registered.';
  }

  // SF-17: a remote member's work_folder is used verbatim on the MEMBER's
  // machine -- `~` and relative paths are never resolved for it (by design; see
  // work-folder-validation.ts). Reject them here so the caller supplies a
  // fully-qualified path instead of the system guessing one at runtime.
  if (!isLocal && !isFullyQualifiedPath(input.work_folder)) {
    return workFolderNotAbsoluteError(input.work_folder, 'Member was NOT registered.');
  }

  // Resolve {{secret.NAME}} / legacy {{secure.NAME}} tokens in password field
  let resolvedPassword = input.password;
  let passwordLegacyNames: string[] = [];
  let passwordFromCloud: CredentialMeta['cloud'];
  if (resolvedPassword) {
    const tokens = findSecretTokens(resolvedPassword);
    let resolved = resolvedPassword;
    const tokenNames = new Set(tokens.map((t) => t.name));
    passwordLegacyNames = tokens.filter((t) => t.legacy).map((t) => t.name);
    for (const name of tokenNames) {
      if (isLiveSecret(name)) {
        return toolRefusal(`[FAIL] '${name}' is a live secret, not a static secret, and cannot be used in the password field. Member was NOT registered.`);
      }
      const entry = credentialResolve(name, input.friendly_name);
      if (entry && 'denied' in entry) return toolRefusal(`[FAIL] ${entry.unavailable ? 'E-SECRET-UNAVAILABLE' : 'E-SECRET-MEMBER-NOT-ALLOWED'}: ${entry.denied} Member was NOT registered.`);
      if (entry && 'expired' in entry) return toolRefusal(`[FAIL] E-SECRET-EXPIRED: ${entry.expired} Member was NOT registered.`);
      if (entry) {
        passwordFromCloud ??= entry.meta.cloud;
        resolved = resolved.replaceAll(`{{secret.${name}}}`, () => entry.plaintext);
        resolved = resolved.replaceAll(`{{secure.${name}}}`, () => entry.plaintext); // legacy spelling
        continue;
      }
      // Credential not found — auto-create via OOB
      // The validator refuses a delivery whose tier choice cannot be stored, so the
      // operator sees the refusal at delivery time instead of 'delivered'.
      const oob = await collectOobApiKey(name, 'register_member', {
        // The field is the SSH password: never ask for it as an "API key".
        prompt: `Enter the SSH password for ${input.username ?? 'the member'}@${input.host ?? input.friendly_name} (stored as secret ${name})`,
        storesSecret: true,
        tierFromDelivery: true,
        validator: (persist) => sessionSetBlockedByExpiredPersistent(name, persist),
      });
      // A refusal fallback (the terminal ended after the validator refused the
      // delivered value) carries the refusal text; say the member was not added.
      if (oob.refused && oob.fallback) return `${oob.fallback} Member was NOT registered.`;
      if ('fallback' in oob) return oob.fallback ?? 'Error: OOB operation cancelled.';
      if (!oob.password) return `❌ No credential received for "${name}". Member was NOT registered.`;
      // Kept after delivery: the persistent record can expire after the validator ran.
      // The tier comes with the delivery: persistent unless --persist:false was typed.
      const persist = oob.persist !== false;
      const blocked = sessionSetBlockedByExpiredPersistent(name, persist);
      if (blocked) return `[FAIL] ${blocked} Member was NOT registered.`;
      const plaintext = decryptPassword(oob.password);
      credentialSet(name, plaintext, persist, 'deny');
      resolved = resolved.replaceAll(`{{secret.${name}}}`, () => plaintext);
      resolved = resolved.replaceAll(`{{secure.${name}}}`, () => plaintext); // legacy spelling
    }
    resolvedPassword = resolved;
    if (passwordLegacyNames.length > 0) {
      logWarn('register_member', legacyTokenWarning(passwordLegacyNames), { id: input.friendly_name, friendlyName: input.friendly_name });
      warnings.push(legacyTokenWarning(passwordLegacyNames));
    }
  }

  // Out-of-band password collection for remote password auth without inline password
  let preEncryptedPassword: string | undefined;
  if (!isLocal && input.auth_type === 'password' && !input.password) {
    const oob = await collectOobPassword(input.friendly_name, 'register_member', {
      prompt: `  Enter SSH password for ${input.username}@${input.host}: `,
    });
    if ('fallback' in oob) return oob.fallback ?? 'Error: OOB operation cancelled.';
    preEncryptedPassword = oob.password;
  }

  // --- model_tiers validation ---
  let normalizedModelTiers: { cheap?: string; standard?: string; premium?: string } | undefined;
  if (input.model_tiers) {
    const values = Object.values(input.model_tiers).filter(Boolean) as string[];
    if (values.length === 0) {
      return '[-] model_tiers was provided but contains no models. Supply at least one model. Member was NOT registered.';
    }
    // Stored as declared: the keys present are the tiers this member serves
    // (fleet-sprint routes by them). Never fill missing tiers here.
    normalizedModelTiers = { ...input.model_tiers };
  } else if ((input.llm_provider ?? 'claude') === 'opencode') {
    warnings.push('No model_tiers provided for opencode member -- adapter defaults will be used. Consider setting model_tiers for correct model resolution.');
  }

  // --- Duplicate folder check ---
  if (hasDuplicateFolder(input.member_type, input.work_folder, input.host, input.port, opts.id, input.llm_provider ?? 'claude')) {
    const scope = isLocal ? 'this machine' : `host ${input.host}:${input.port}`;
    const code = opts.id ? 'E-FOLDER-TAKEN: ' : '';
    const kind = (input.llm_provider ?? 'claude') === 'none' ? 'LLM-less' : 'LLM';
    return `❌ ${code}Another ${kind} member already uses folder "${input.work_folder}" on ${scope} (a folder may hold one LLM member and one LLM-less member). Member was NOT registered.`;
  }

  // --- Cloud: get instance state and resolve host ---
  let resolvedHost = input.host;
  let skipSshOps = false;

  if (isCloud) {
    const cloudConfigForCheck: CloudConfig = {
      provider: 'aws',
      instanceId: input.cloud_instance_id!,
      region: input.cloud_region ?? 'us-east-1',
      profile: input.cloud_profile,
      idleTimeoutMin: input.cloud_idle_timeout_min ?? 30,
    };

    try {
      const instanceState = await awsProvider.getInstanceState(cloudConfigForCheck);
      if (instanceState === 'terminated') {
        return `❌ EC2 instance ${cloudConfigForCheck.instanceId} is terminated and cannot be used. Member was NOT registered.`;
      }
      if (instanceState === 'running') {
        // Auto-resolve host from AWS if not provided
        if (!resolvedHost) {
          try {
            resolvedHost = await awsProvider.getPublicIp(cloudConfigForCheck);
          } catch {
            warnings.push('Instance is running but could not get public IP — provide host manually via update_member after registration.');
          }
        }
      } else {
        // stopped / stopping / pending — skip SSH ops
        skipSshOps = true;
        warnings.push(`Instance is "${instanceState}" — skipping connectivity check. Run execute_command after the instance starts to verify SSH access.`);
      }
    } catch (e) {
      const msg = (e as Error).message;
      warnings.push(`Could not verify instance state: ${msg}. Proceeding with registration.`);
      skipSshOps = true;
    }
  }

  // --- Build cloud config ---
  const cloudConfig: CloudConfig | undefined = isCloud ? {
    provider: 'aws',
    instanceId: input.cloud_instance_id!,
    region: input.cloud_region ?? 'us-east-1',
    profile: input.cloud_profile,
    idleTimeoutMin: input.cloud_idle_timeout_min ?? 30,
    ...(input.cloud_activity_command ? { activityCommand: input.cloud_activity_command } : {}),
  } : undefined;

  // --- Build tempAgent ---
  const tempAgent: Agent = {
    id: opts.id ?? uuid(),
    friendlyName: input.friendly_name,
    agentType: input.member_type,
    host: isLocal ? undefined : (resolvedHost ?? ''),
    port: isLocal ? undefined : input.port,
    username: isLocal ? undefined : input.username,
    authType: isLocal ? undefined : (input.auth_type ?? (isCloud ? 'key' : undefined)),
    encryptedPassword: preEncryptedPassword ?? ((!isLocal && resolvedPassword) ? encryptPassword(resolvedPassword) : undefined),
    keyPath: isLocal ? undefined : input.key_path,
    workFolder: input.work_folder,
    createdAt: new Date().toISOString(),
    gitAccess: input.git_access,
    gitRepos: input.git_repos,
    // apra-fleet-5oo: an explicitly-supplied provider always wins and is never
    // probed for. 'none' is an explicit "this member has no VCS provider"
    // declaration -- it is NOT an Agent.vcsProvider value (src/types.ts), so it
    // is recorded as absent here and only suppresses the warning below.
    vcsProvider: (input.vcs_provider && input.vcs_provider !== 'none') ? input.vcs_provider : undefined,
    cloud: cloudConfig,
    llmProvider: input.llm_provider ?? 'claude',
    modelCheap: input.model_cheap,
    modelStandard: input.model_standard,
    modelPremium: input.model_premium,
    unattended: (input.unattended === 'false' ? false : input.unattended) ?? false,
    modelTiers: normalizedModelTiers,
    category: input.category,
    tags: input.tags,
    codeIntelProvider: input.code_intel_provider,
    unreservable: input.unreservable ?? false,
    shell: input.shell,
    ...opts.record,
  };

  // --- SSH-dependent steps (skipped for stopped cloud instances) ---
  let detectedOS: Agent['os'] = isCloud ? 'linux' : undefined;
  let claudeVersion: string | undefined;
  let connResult: { ok: boolean; latencyMs?: number; error?: string } = { ok: true };
  let agentProvisionResult: ProvisionResult | undefined;
  // apra-fleet-5oo: true only when the provider below was resolved by probing
  // the member's own git remote (never when the caller supplied it), so the
  // result line can say where the value came from.
  let vcsProviderAutoDetected = false;

  if (!skipSshOps) {
    const strategy = getStrategy(tempAgent);

    // Step 1: Test connectivity
    connResult = await strategy.testConnection();
    if (!connResult.ok) {
      const target = isLocal ? 'local machine' : `${resolvedHost}:${input.port}`;
      if (isCloud) {
        warnings.push(`SSH connectivity check failed: ${connResult.error}. Update host via update_member when the instance starts.`);
      } else {
        return `❌ Failed to connect to ${target} — ${classifySshError(connResult.error ?? '')}\nMember was NOT registered.`;
      }
    }

    // Step 2: Detect OS
    if (isLocal) {
      const p = process.platform;
      detectedOS = p === 'win32' ? 'windows' : p === 'darwin' ? 'macos' : 'linux';
    } else if (!isCloud) {
      detectedOS = 'linux';
      try {
        const noop = { stdout: '', stderr: '', code: 1 };
        const [unameResult, verResult, psResult] = await Promise.all([
          strategy.execCommand('uname -s', 10000).catch(() => noop),
          strategy.execCommand('ver', 10000).catch(() => noop),
          strategy.execCommand('echo $env:OS', 10000).catch(() => noop),
        ]);
        detectedOS = detectOS(unameResult.stdout, verResult.stdout + ' ' + psResult.stdout);
      } catch {
        warnings.push('Could not detect OS — defaulting to Linux');
      }
    } else {
      // Cloud + running: assume linux (GPU instances are Linux)
      detectedOS = 'linux';
    }
    tempAgent.os = detectedOS;

    // Step 2b: probe which Windows shell this member actually has (gitbash /
    // pwsh7 / powershell5). Windows-only, and skipped entirely when the
    // operator supplied `shell` explicitly -- an explicit value always wins
    // (apra-fleet-7dir.1.3). Never fails registration: probeWindowsShell
    // degrades to powershell5 with a warning.
    if (shouldProbeShell(detectedOS, tempAgent.shell)) {
      // A remote member's raw command strings are handed straight to its own
      // sshd DefaultShell (see shell-probe.ts's isProvenRemoteBashChannel doc
      // comment) -- a Git-bash binary being installed there proves nothing
      // about that, unlike a local member where LocalStrategy spawns the
      // resolved bash.exe path directly.
      const probeTransport = tempAgent.agentType === 'local' ? 'local' : 'ssh';
      const probe = await probeWindowsShell((command, timeoutMs) => strategy.execCommand(command, timeoutMs), probeTransport);
      tempAgent.shell = probe.shell;
      if (probe.warning) warnings.push(probe.warning);
    }

    // The registration-time probes below must speak the SAME shell the member
    // was just registered with, so pass it -- a gitbash member gets bash
    // strings, every other value resolves exactly as before.
    const cmds = getOsCommands(detectedOS, tempAgent.shell);
    const provider = getProvider(input.llm_provider ?? 'claude');
    const providerName = provider.name;
    // No-LLM members (apra-fleet-us9.14) have no CLI to verify or authenticate --
    // NoneProvider.versionCommand() throws by design (see providers/none.ts), so
    // this must be skipped entirely rather than merely tolerating a rejection.
    const isNoLlm = providerName === 'none';

    const versionCheck = isNoLlm ? Promise.resolve() : strategy.execCommand(cmds.agentVersion(provider), 15000)
      .then(r => {
        r.code === 0
          ? (claudeVersion = r.stdout.trim())
          : warnings.push(`${providerName} CLI not found on ${isLocal ? 'this machine' : 'remote machine'} — install it before using execute_prompt`);
      })
      .catch(() => { warnings.push(`Could not verify ${providerName} CLI availability`); });

    const authCheck = isNoLlm ? Promise.resolve() : (!isLocal
      ? strategy.execCommand(cmds.agentVersion(provider), 60000)
          .then(r => { r.code !== 0 && warnings.push(`${providerName} CLI not available — you may need to run provision_llm_auth`); })
          .catch(() => { warnings.push(`${providerName} CLI check timed out or failed — run provision_llm_auth to set up authentication`); })
      : Promise.resolve());

    const mkdirCheck = isLocal
      ? import('node:fs').then(({ mkdirSync }) => {
          mkdirSync(input.work_folder, { recursive: true });
        }).catch(() => { warnings.push(`Could not create folder "${input.work_folder}"`); })
      : strategy.execCommand(cmds.mkdir(input.work_folder), 10000)
          .catch(() => { warnings.push(`Could not create folder "${input.work_folder}"`); });

    // Step 3b: best-effort VCS-provider detection (apra-fleet-5oo).
    //
    // Registration could previously mint a fully dispatch-capable member with
    // Agent.vcsProvider left unset -- nothing here ever asked for or detected
    // it -- and the gap only surfaced hours later, mid-sprint, when
    // fleet-sprint's VCSModule.resolveProvider() threw "member has no
    // registered VCS provider" on the member's first push/PR.
    //
    // Modelled on the Windows shell probe above (shouldProbeShell /
    // probeWindowsShell) in both spirit and failure behavior: an explicit
    // operator value skips the probe entirely, and the probe itself NEVER
    // fails registration -- a work folder with no git repo in it yet is the
    // common "register before clone" case, not an error. It degrades to a
    // loud warning below instead.
    //
    // Runs INSIDE the Promise.all below rather than after it: the probe is
    // independent of the CLI/auth/mkdir checks, so sequencing it behind them
    // would add a whole extra SSH round trip to every registration for no
    // ordering reason. Racing mkdirCheck is harmless in particular: a folder
    // mkdir had to CREATE cannot contain a git repo, so the probe's answer is
    // the same ("no remote") whichever of the two lands first.
    const vcsProviderCheck = input.vcs_provider
      ? Promise.resolve()
      : strategy.execCommand(cmds.gitRemoteOrigin(input.work_folder), 15000)
          .then(remoteRes => {
            // Take stdout regardless of exit code: both OS builders swallow
            // the failure ("|| true" / "try {} catch {}") so an absent repo
            // yields empty output rather than a non-zero code, and stderr is
            // never a URL.
            const remoteUrl = String(remoteRes.stdout ?? '').trim().split(/\r?\n/)[0].trim();
            const detected = detectVcsProviderFromRemoteUrl(remoteUrl);
            if (detected) {
              tempAgent.vcsProvider = detected;
              vcsProviderAutoDetected = true;
            }
          })
          .catch(() => { /* Best effort -- fall through to the warning below. */ });

    await Promise.all([versionCheck, authCheck, mkdirCheck, vcsProviderCheck]);

    // AGY: create the member's own agy project (`agy --new-project`) and bind
    // it by id; every dispatch passes --project <id> and compose_permissions
    // writes the member's grants into that project's file. Without it agy
    // runs under the machine-wide default-cli-project. Refused registration
    // rather than a member that cannot be bound. Needs the work folder, so it
    // runs after mkdirCheck.
    if (connResult.ok && providerName === 'agy') {
      try {
        const ensured = await ensureAgyProject(tempAgent, { persist: false });
        if (ensured.modelWarning) warnings.push(ensured.modelWarning);
      } catch (e: any) {
        return `ERROR: could not create the agy project for "${input.friendly_name}": ${e?.message ?? String(e)}\nMember was NOT registered.`;
      }
    }

    // --- Provision role-agent definition files (planner.md, doer.md, ...) ---
    // Remote members have their own home dir and never receive these via install() --
    // only when connectivity is confirmed do we attempt the probe/push round trip.
    if (connResult.ok) {
      agentProvisionResult = await provisionAgents(tempAgent);
      if (agentProvisionResult.warning) warnings.push(agentProvisionResult.warning);

      // Project-level agent files in the work folder shadow the managed role
      // set (local and remote members alike). Never throws.
      const shadowWarning = await recheckProjectAgentShadows(tempAgent);
      if (shadowWarning) warnings.push(shadowWarning);

      // apra-fleet-eft.40.2: seed Claude workspace trust for this member's work folder
      // so composed project-scoped permissions are honored on the first dispatch,
      // even if the member was never opened interactively. Best-effort/non-fatal;
      // non-Claude providers no-op.
      await seedWorkspaceTrust(tempAgent, strategy, 'register_member');
    }

    // --- Validate opencode model_tiers against available models ---
    if (!skipSshOps && (input.llm_provider ?? 'claude') === 'opencode' && normalizedModelTiers) {
      const { warnings: tierWarnings } = await validateOpenCodeModelTiers(tempAgent, normalizedModelTiers);
      warnings.push(...tierWarnings);
    }
    // Providers whose CLI lists its models (agy): same check, and a member
    // that cannot run the listing still registers, with a warning.
    if (!skipSshOps && provider.listModelsArgs && normalizedModelTiers) {
      const { warnings: tierWarnings } = await validateProviderModelTiers(tempAgent, provider, normalizedModelTiers);
      warnings.push(...tierWarnings);
    }
  } else {
    tempAgent.os = detectedOS;
    if (normalizedModelTiers && getProvider(input.llm_provider ?? 'claude').listModelsArgs) {
      warnings.push('model_tiers were saved without checking against the CLI\'s model list: the member is not reachable yet. Run update_member with model_tiers once it is.');
    }
    if (isCloud && (input.llm_provider ?? 'claude') !== 'none') {
      warnings.push(`${input.llm_provider ?? 'claude'} CLI and auth not verified — run provision_llm_auth after the instance starts.`);
      warnings.push('Agent files not provisioned -- run update_member after the instance starts.');
      warnings.push('Workspace trust not seeded -- run update_member after the instance starts.');
    }
  }

  // apra-fleet-5oo: registration must never silently produce a dispatch-capable
  // member that cannot push or open a PR. Registration is NOT refused (that
  // would break the common "register the member, then clone into its work
  // folder" flow), but the gap is surfaced HERE, loudly, at registration time
  // rather than reactively hours into an unattended sprint. A member with
  // llm_provider 'none' never dispatches an agent and never pushes, so it is
  // exempt; so is an explicit vcs_provider (including 'none').
  if (!tempAgent.vcsProvider && !input.vcs_provider && (input.llm_provider ?? 'claude') !== 'none') {
    warnings.push('VCS provider could not be determined (no git remote found, or vcs_provider not supplied) -- this member will be UNABLE to push or open a PR until provisioned. Run provision_vcs_auth with an explicit provider (github/bitbucket/azure-devops) -- it requires the provider, it does not detect one, and sets vcsProvider as a side effect of provisioning credentials. Or run update_member with vcs_provider set to record the provider directly, without provisioning credentials. Re-registering this member is NOT a remedy -- the same folder path is rejected as a duplicate registration.');
  }

  // OS support warning for cloud members: cloud features are designed for Linux
  if (isCloud && tempAgent.os !== 'linux') {
    const osLabel = tempAgent.os ?? 'unknown';
    warnings.push(`Cloud features (GPU detection, task wrapper, activity monitoring) are designed for Linux. Some features may not work on ${osLabel}.`);
  }

  // Auto-assign icon
  const existing = opts.id ? getAgent(opts.id) : undefined;
  tempAgent.icon = existing?.icon ?? assignIcon(getAllAgents().map(a => a.icon).filter(Boolean) as string[]);

  // Persist. A repeated pre-assigned id updates its one entry in place.
  if (existing) {
    updateAgent(tempAgent.id, { ...tempAgent, createdAt: existing.createdAt });
  } else {
    addAgent(tempAgent);
  }
  if (tempAgent.encryptedPassword) noteCloudSecretCopy(passwordFromCloud, 'ssh-password', tempAgent.id);
  logLine('register_member', `id=${tempAgent.id} name=${tempAgent.friendlyName} type=${tempAgent.agentType}`, tempAgent);
  writeStatusline();

  // SF-18: warm the member's home-dir cache.
  //
  // Every provider's transcript path is built under the MEMBER's home dir
  // (issue #390). Only pollDirectoryActivity ever probed it, and that runs
  // exclusively for provisional (AGY/OpenCode) dispatches -- so for Claude
  // members, whose entries always carry a caller-minted logFilePath, the
  // cache was never populated and the synchronous dispatch path
  // (getCachedMemberPathContext) permanently used the username-convention
  // GUESS. A member with a relocated or domain-suffixed home then got a
  // transcript path that cannot exist, which silently disables stall detection
  // for it.
  //
  // Fired here (registration) rather than on the dispatch path so the FIRST
  // dispatch already benefits, and deliberately NOT awaited: registration's
  // reported result must not depend on it, and nothing downstream blocks on it.
  if (!isLocal && !skipSshOps && connResult.ok) {
    void getMemberHomeDir(tempAgent).catch(() => { /* best effort -- falls back to the guess */ });
  }

  // --- Auto-run compose_permissions for the member's role/tags (apra-fleet-5oo.1) ---
  // register_member must not leave a member with an attribution-only settings
  // stub: compose_permissions is the single source of truth for the member's
  // composed permission allowlist, so it is run automatically here rather than
  // relying on a separate manual step nobody is forced to take. Tags are
  // already known at registration time; fall back to the 'doer' role when no
  // doer/reviewer tag was supplied (matches compose_permissions' own default
  // primary-mode resolution). Refusal is the only failure mode: if
  // compose_permissions itself fails, the registration must NOT be reported as
  // fully successful.
  // Skipped for a member self-registration (opts.skipCompose): the orchestrator
  // composed this member already -- see RegisterMemberOptions.skipCompose.
  let composeResult: string | undefined;
  if (!opts.skipCompose) {
    try {
      composeResult = await composePermissions({
        member_id: tempAgent.id,
        role: 'doer',
        tags: tempAgent.tags,
      });
    } catch (e: any) {
      composeResult = `compose_permissions threw: ${e?.message ?? String(e)}`;
    }
  }
  if (composeResult !== undefined && !composeResult.startsWith('✅')) {
    // Strip any leading non-ASCII status glyph from the underlying tool's
    // message so this hard-failure report stays ASCII (repo convention).
    const asciiDetail = composeResult.replace(/^[^\x00-\x7F]+\s*/, '');
    return `ERROR: member not provisioned -- "${tempAgent.friendlyName}" was registered but compose_permissions failed: ${asciiDetail}`;
  }

  // Block global apra-fleet MCP + skills inside local agy member workspaces
  if (isLocal && (input.llm_provider ?? 'claude') === 'agy') {
    writeAgyWorkspaceOverlays(input.work_folder);
  }

  // Interactive session bootstrap for local Claude members
  const name = input.friendly_name;
  const memberProvider = input.llm_provider ?? 'claude';
  if (isLocal && memberProvider === 'claude' && interactiveBootstrapEnabled()) {
    // HIGH-1: Verify fleet server is running before spawning.
    // Resolve the ACTUAL running instance (server.json, singleton-managed) instead of
    // assuming DEFAULT_PORT -- this respects APRA_FLEET_PORT and EADDRINUSE fallback.
    const instance = await interactiveBootstrapDeps.checkRunningInstance();
    if (!instance.running) {
      return `❌ Fleet server not running. Start it first with apra-fleet start, then re-run register_member.`;
    }

    // The member reaches the fleet server through the per-folder apra-fleet
    // MCP entry compose_permissions already wrote above (?member=<uuid>); the
    // issuer here only scopes the session registry to this workspace.
    const { getTokenIssuer } = await import('../services/token-issuer.js');
    const issuer = getTokenIssuer();

    // CRITICAL-2: Kill existing claude process for this member before re-spawning
    const { sessionRegistry } = await import('../services/session-registry.js');
    const existingSession = sessionRegistry.get(issuer.workspaceId(), tempAgent.id);
    if (existingSession?.pid) killLaunchedInteractive(existingSession.pid, name);

    try {
      const proc = await startInteractiveClaude(tempAgent);
      proc.unref();
      if (proc.pid) {
        trackLaunchedInteractive(proc);
        sessionRegistry.register({
          member_id: tempAgent.id,
          workspace_id: issuer.workspaceId(),
          role: 'doer',
          work_folder: input.work_folder,
          server: null,
          pid: proc.pid,
          status: 'idle',
        });
      }
      if (proc.pid) logLine('register_member', `Launched claude for member ${name}, pid ${proc.pid}`);
      else warnings.push('Could not launch claude; see the server log for the reason.');
    } catch (e: any) {
      warnings.push(`Could not launch claude: ${e.message}`);
    }
  }

  // --- fleetMcp: install/probe the member's own apra-fleet (apra-fleet-b4g.56) ---
  // Never fails registration: every outcome is a recorded, recoverable status.
  // Skipped when this call IS a member self-registration (CLI --id, run by the
  // orchestrator on the member's own install): probing from there would recurse.
  let fleetMcpLine: string | undefined;
  if (!opts.id && !opts.skipFleetMcp) {
    try {
      // A fleet install also (re)writes the per-folder MCP entry before it is
      // checked, so this one call ends at fleetMcp=available.
      const install = (input.fleet_install ?? 'auto') !== 'skip';
      const status = await refreshMemberFleetMcp(
        tempAgent, getMemberFleetMcpDeps(),
        { install, writeMcpEntry: install, replaceFull: install && input.fleet_install === 'replace-full' },
      );
      fleetMcpLine = status.state === 'available'
        ? `available${status.version ? ` (apra-fleet ${status.version})` : ''}${(status.installFailure || status.replacedFullInstall) && status.detail ? ` -- ${status.installFailure ? 'warning: ' : ''}${status.detail}` : ''}`
        : `unavailable (${status.reason ?? 'unknown'})${status.detail ? ` -- ${status.detail}` : ''}`;
      fleetMcpLine += beadsStatusNote(status);
      // A requested install that did not happen never fails registration: it
      // is a prominent WARNING with the consequence, reason and manual steps.
      const installWarning = fleetInstallWarning(tempAgent.friendlyName, status);
      if (installWarning) {
        fleetMcpLine += installWarning.startsWith('NOTICE') ? ' (see NOTICE below)' : ' (see WARNING below)';
        warnings.unshift(installWarning);
      }
    } catch (e: any) {
      fleetMcpLine = `unavailable (probe-failed) -- ${e?.message ?? String(e)}`;
    }
  }

  let result = `✅ Member registered successfully!\n\n`;
  result += `  Icon:    ${tempAgent.icon}\n`;
  result += `  ID:      ${tempAgent.id}\n`;
  result += `  Name:    ${tempAgent.friendlyName}\n`;
  result += `  Type:    ${tempAgent.agentType}${isCloud ? ' (cloud)' : ''}\n`;
  if (!isLocal) {
    result += `  Host:    ${tempAgent.host || '(pending — set when instance starts)'}:${tempAgent.port}\n`;
  }
  result += `  OS:      ${detectedOS}\n`;
  result += `  Folder:  ${tempAgent.workFolder}\n`;
  result += `  Provider: ${tempAgent.llmProvider ?? 'claude'}\n`;
  if (tempAgent.llmProvider === 'agy' && tempAgent.agyProjectId) {
    result += `  AGY project: ${tempAgent.agyProjectId}\n`;
  }
  if (tempAgent.vcsProvider) {
    result += `  VCS Provider: ${tempAgent.vcsProvider}${vcsProviderAutoDetected ? ' (auto-detected from origin)' : ''}\n`;
  } else if (input.vcs_provider === 'none') {
    result += `  VCS Provider: none (declared explicitly -- this member cannot push or open a PR)\n`;
  }
  if (tempAgent.category) {
    result += `  Category: ${tempAgent.category}\n`;
  }
  if (tempAgent.tags && tempAgent.tags.length > 0) {
    result += `  Tags:     ${tempAgent.tags.join(', ')}\n`;
  }
  if (tempAgent.unreservable) {
    result += `  Unreservable: true (shared -- never exclusively reserved)\n`;
  }
  if (tempAgent.modelCheap) result += `  Model Cheap: ${tempAgent.modelCheap}\n`;
  if (tempAgent.modelStandard) result += `  Model Standard: ${tempAgent.modelStandard}\n`;
  if (tempAgent.modelPremium) result += `  Model Premium: ${tempAgent.modelPremium}\n`;
  if (tempAgent.modelTiers) {
    const mt = tempAgent.modelTiers;
    result += `  Model Tiers: cheap=${mt.cheap ?? '-'} standard=${mt.standard ?? '-'} premium=${mt.premium ?? '-'}\n`;
    result += servedTiersNote(mt);
  }
  if (claudeVersion) {
    result += `  CLI:     ${claudeVersion}\n`;
  }
  if (agentProvisionResult) {
    if (agentProvisionResult.skippedReason) {
      result += `  Agents:  skipped (${agentProvisionResult.skippedReason})\n`;
    } else if (agentProvisionResult.pushed.length > 0) {
      result += `  Agents:  ${agentProvisionResult.pushed.length} file(s) provisioned\n`;
    } else {
      result += `  Agents:  up to date\n`;
    }
  }
  if (!isLocal) {
    result += `  Auth:    ${tempAgent.authType}\n`;
    if (connResult.latencyMs !== undefined) {
      result += `  Latency: ${connResult.latencyMs}ms\n`;
    }
  }
  if (fleetMcpLine) {
    result += `  fleetMcp: ${fleetMcpLine}\n`;
  }
  if (isCloud && cloudConfig) {
    result += `  Cloud:   ${cloudConfig.provider} / ${cloudConfig.instanceId} / ${cloudConfig.region}\n`;
    result += `  Idle:    ${cloudConfig.idleTimeoutMin}min\n`;
  }

  if (warnings.length > 0) {
    result += `\n⚠️ Warnings:\n`;
    for (const w of warnings) {
      result += `  - ${w}\n`;
    }
  }

  return result;
}

