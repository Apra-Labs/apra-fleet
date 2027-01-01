export type { CloudConfig } from './services/cloud/types.js';
import type { CloudConfig } from './services/cloud/types.js';

export type LlmProvider = 'claude' | 'codex' | 'copilot' | 'agy' | 'opencode' | 'none';

/** A git sign-in whose token comes from a live secret: renewed by the fleet server before it expires. Names, times and non-secret fields only. */
export interface LiveVcsSecret {
  /** The live secret NAME. */
  name: string;
  /** The field of provision_vcs_auth that held it. */
  field: 'token' | 'api_token' | 'pat';
  /** ISO time from which the token is replaced. */
  refreshAt: string;
  /** SHA-256 of the token last written to the member, encrypted, so that an
   *  unchanged one is not written again. Absent when its file was removed. */
  digest?: string;
  /** The non-secret inputs of the provision, so a renewal deploys the same way. */
  inputs: Record<string, unknown>;
}

/** One VCS credential a member holds under one label (Agent.vcsCredentials). */
export interface VcsCredentialRecord {
  provider: 'github' | 'bitbucket' | 'azure-devops';
  /** Set when the token came from a live secret (see LiveVcsSecret). */
  liveSecret?: LiveVcsSecret;
  /** The git credential scope URL the helper was registered for. */
  scopeUrl: string;
  /** ISO 8601 expiry of the deployed token, when known. */
  expiresAt?: string;
  /** True when the helper is this member's own per-member file, registered
   *  through the dispatch environment (src/services/vcs-git-env.ts). Absent on
   *  an entry deployed by a release that wrote the shared per-OS-user file and
   *  the global git config key (a "legacy" entry). */
  memberScoped?: boolean;
  /** Names of the credential-store secrets the token came from ({{secret.NAME}}
   *  in token/api_token/pat). Names only, never a value. Absent when the token
   *  was literal or collected out of band, and on entries from older releases.
   *  Local secrets only (a cloud secret: cloudSecret); the cloud device
   *  upload keeps them local. */
  secretNames?: string[];
  /** Set when the token came from a cloud secret (cloud device sync): the
   *  sign-in is renewed and removed with it (cloud-secret-signins.ts). */
  cloudSecret?: CloudSignIn;
  /** A deploy from a cloud secret over this sign-in began and its end is not
   *  known: the file may hold the cloud value. Settled by the digest. */
  unsettled?: UnsettledCloudDeploy;
}

export interface UnsettledCloudDeploy {
  provider: 'github' | 'bitbucket' | 'azure-devops';
  scopeUrl: string;
  cloudSecret: CloudSignIn;
  /** SHA-256 of the value, encrypted. */
  digest: string;
  since: string;
}

/** The cloud secret a git sign-in was made from. Names, ids and times only, never a value. */
export interface CloudSignIn {
  id: string;
  name: string;
  /** The version of the value on the member. */
  valueVersion: number;
  /** The join it belongs to. */
  workspaceId: string;
  deviceId: string;
  /** Epoch ms: when the secret expires. */
  expiresAt?: number;
  /** The file on the member must go: it is no longer used, and removing it is tried until it worked. */
  removal?: { why: CloudSignInEnd; since: string };
}

export type CloudSignInEnd = 'withdrawn' | 'detached' | 'not-for-member' | 'expired' | 'refused' | 'left' | 'off' | 'incomplete';

/**
 * What is left on a member of a sign-in the fleet's GitHub App made, after the
 * server removed it because it expired (Agent.expiredAppSignIns). NOT a
 * credential: nothing is on the member and nothing can be read from it. It
 * tells the fleet-sprint engine that a new App token replaces no sign-in a
 * person set up.
 */
export interface ExpiredAppSignIn {
  provider: 'github';
  label: string;
  scopeUrl: string;
  /** ISO 8601 */
  expiredAt: string;
  madeBy: 'github-app';
}

export interface Agent {
  id: string;
  friendlyName: string;
  agentType: 'local' | 'remote' | 'relay';
  /** Hub-side member id this agent is addressed by over the relay (only
   *  set/used for agentType: 'relay' -- apra-fleet-jfn). Maps a local
   *  registry entry to the hub's member record, which relay-executor.ts's
   *  getAgentForMember (the reverse direction) and RelayStrategy (this
   *  direction) both key on. */
  relayMemberId?: string;
  /** This member's id in the cloud workspace and the joined device it was
   *  linked on. Written only with cloud.deviceSync on, by the device sync and
   *  by `apra-fleet join`, from the cloud's own answer (POST device/members,
   *  this device's members in bootstrap matched by work folder, or the join
   *  reply's default member). Cloud scope is keyed on
   *  it, never on the name, so a local rename keeps the member's cloud
   *  secrets. Absent on records from before it existed: those link at the
   *  next sync pass. Ignored when deviceId is not the joined device's. */
  cloudMember?: { id: string; deviceId: string };
  cloud?: CloudConfig;
  host?: string;
  port?: number;
  username?: string;
  authType?: 'password' | 'key';
  encryptedPassword?: string;
  /** Name of a live secret that supplies the SSH password: minted at each connect, never stored. Never set together with encryptedPassword. */
  passwordSecret?: string;
  keyPath?: string;
  workFolder: string;
  sessionId?: string;
  /** Server build (serverVersion) that recorded sessionId. A default resume
   *  (resume=true) of a session recorded under another build -- or with no
   *  stamp, i.e. before this field existed -- starts fresh instead: the old
   *  session's transcript lists tools/MCP config that build no longer serves. */
  sessionServerVersion?: string;
  os?: 'windows' | 'macos' | 'linux';
  /** Windows shell this member's OS commands should target. Only meaningful
   *  when os is 'windows' -- non-windows members leave this unset. Set by
   *  the Windows shell probe (apra-fleet-7dir.1.3) or an explicit operator
   *  override on register_member/update_member. */
  shell?: 'gitbash' | 'pwsh7' | 'powershell5';
  createdAt: string;
  lastUsed?: string;
  icon?: string;
  gitAccess?: 'read' | 'push' | 'push+pr' | 'admin' | 'issues' | 'security' | 'full';
  gitRepos?: string[];
  vcsProvider?: 'github' | 'bitbucket' | 'azure-devops';
  vcsTokenExpiresAt?: string;  // ISO 8601
  /** The label/scopeUrl actually used for the LAST provision_vcs_auth deploy
   *  on this agent. scheduleCredentialCleanup's timer reads these back so the
   *  eventual revoke targets the exact same credential-helper file/config-key
   *  pair the deploy wrote, instead of guessing at unlabeled/default-host
   *  values that may belong to a different, still-valid credential. */
  vcsCredentialLabel?: string;
  vcsCredentialScopeUrl?: string;
  /** Every VCS credential provision_vcs_auth deployed on this member, keyed by
   *  label, so one member can hold several labels at once (e.g. 'github' and
   *  'github-issues'). Read it through getVcsCredentials()
   *  (src/services/vcs-credential-record.ts), which migrates a registry entry
   *  that only carries the legacy single fields above into a one-label map.
   *  The legacy single fields are still written, mirroring the most recently
   *  provisioned label, for readers that predate this map. */
  vcsCredentials?: Record<string, VcsCredentialRecord>;
  /** Marks of expired and removed GitHub App sign-ins. Kept apart from
   *  vcsCredentials so that no reader of credentials can count one. Written
   *  only by src/services/vcs-credential-record.ts. */
  expiredAppSignIns?: ExpiredAppSignIn[];
  llmProvider?: LlmProvider;  // default: 'claude' for backwards compat
  /** AGY only: id of the member's own agy project (~/.gemini/config/projects/<id>.json),
   *  created by `agy --new-project` and passed as `--project <id>` on every dispatch.
   *  compose_permissions writes the member's grants into that file. Absent for
   *  members registered before project binding; provisioned on their next
   *  compose_permissions or execute_prompt. */
  agyProjectId?: string;
  modelCheap?: string;
  modelStandard?: string;
  modelPremium?: string;
  encryptedEnvVars?: Record<string, string>;  // envVarName -> encrypted value
  /** LLM credentials provision_llm_auth itself delivered to this member:
   *  credential file paths (the provider's remotePath form) it installed and
   *  env var names it persisted (shell profile / User env). remove_member
   *  removes only what is listed here; absent (older release, or never
   *  provisioned by the fleet) means nothing is removed -- the files and vars
   *  may be the machine owner's own CLI login. */
  llmAuthDelivered?: { files: string[]; envVars: string[] };
  /** The order of the cloud console that made this member on this device
   *  (src/services/cloud-member-orders.ts), written in the same write as the
   *  member itself. Only a member with the mark of the present join can be
   *  removed from the console; cloudMember alone never says that an order made it. */
  cloudOrder?: { memberId: string; workspaceId: string; deviceId: string; joinedAt: number; folder: string };
  lastBranch?: string;
  tokenUsage?: { input: number; output: number };
  unattended?: false | 'auto' | 'dangerous';
  lastLlmActivityAt?: string;  // ISO 8601
  modelTiers?: { cheap?: string; standard?: string; premium?: string };
  category?: string;
  tags?: string[];
  codeIntelProvider?: 'codebase-memory' | 'gitnexus' | 'none';
  /** sprintId that currently reserves this member for exclusive dispatch, or
   *  null/absent when unreserved. Server-side reservation authority
   *  (apra-fleet-eft.10) -- closes the manual-CLI bypass around the
   *  service-local supervisor ledger. Set/enforced by later eft.10.x tasks;
   *  this field only introduces and persists the value. */
  reservedBy?: string | null;
  /** This member fills a role (e.g. fleet-sprint's `backlog`) that is
   *  designed to be shared by more than one sprint at once, so it can never
   *  be exclusively reserved: reserve/release/force_release are no-op
   *  successes and overlap guards skip it. Defaults to false/absent. */
  unreservable?: boolean;
  /** Last OBSERVED state of this member's own apra-fleet MCP server (install,
   *  self-registration, per-folder MCP entry, MEMBER session). Never sticky:
   *  every probe overwrites it, so a manual fix flips unavailable -> available
   *  on the next probe with no restart (src/services/member-fleet-install.ts). */
  fleetMcp?: FleetMcpStatus;
  /** Remote members: the port the member's OWN apra-fleet install records in
   *  its member-install marker, i.e. where its server listens. memberMcpUrl
   *  builds the member's MCP URL from it; absent means the install recorded
   *  no port (the built-in default is used, and fleetMcp detail says so).
   *  Set by the fleetMcp probe (recordFleetMcpStatus) and kept separate from
   *  fleetMcp so a later status overwrite never silently drops it. */
  memberMcpPort?: number;
  /** Remote members: the member install's member access secret
   *  (<data dir>/member-access.key there), encrypted like encryptedPassword.
   *  Its server accepts a `?member=` session only with this secret in the
   *  X-Apra-Fleet-Member-Secret header (src/services/member-access-secret.ts).
   *  Set by the fleetMcp probe; absent until it read the secret. */
  encryptedMemberMcpSecret?: string;
}

/** Observation of a member's apra-fleet MCP server (see Agent.fleetMcp). */
export interface FleetMcpStatus {
  state: 'available' | 'unavailable';
  /** Machine-readable cause when unavailable (e.g. install-too-old,
   *  E-FOLDER-TAKEN, mcp-entry-missing, no-per-project-mcp). */
  reason?: string;
  /** apra-fleet version the member's own install reports, when known. */
  version?: string;
  /** ISO 8601 time of the probe that produced this observation. */
  checkedAt: string;
  /** Human-readable diagnostic for the reason. Never required. */
  detail?: string;
  /** True when the member's KB/code tools could not be verified (e.g. agy),
   *  so callers must treat it as unverified (it gets the injected KB block). */
  unverified?: boolean;
  /** ISO 8601 time this fleet last SUCCESSFULLY installed apra-fleet on the
   *  member (ensureOnce returned installed:true). Written only by a successful
   *  fleet install and carried across later probes; never set by a refusal or
   *  an observation-only probe. An observation only: it is NOT an ownership
   *  signal (a human full install over a fleet install clears the marker but
   *  leaves this set); the member-install marker alone is (see
   *  memberHasInstallMarker), and the fleet never sends --force-stop-full-install. */
  fleetInstalledAt?: string;
  /** A requested apra-fleet upgrade that failed before the member was touched
   *  (no arch/source, download, checksum or transfer failure) while the older
   *  install stayed in use. Present on available and unavailable statuses so a
   *  later step can never hide it; `detail` names it too. */
  installFailure?: { reason: string; detail?: string };
  /** Present only when the beads CLI (bd) is NOT usable on a remote member
   *  (neither on its PATH nor in <home>/.apra-fleet/bin): sprint roles there
   *  cannot run bd. Independent of `state` (the KB/code tools may still work);
   *  absent when bd works or could not be probed. 'version-mismatch': bd runs but
   *  is off the pinned major.minor (E-BD-VERSION-MISMATCH); sprints refuse the member. */
  beads?: { state: 'missing' | 'broken' | 'version-mismatch'; detail: string; fix: string };
  /** Remote members: the port the member's MCP URL uses, as resolved by this
   *  probe from the member's own install. Absent when the probe did not get
   *  that far (the previously recorded port is kept then). */
  port?: number;
  /** Where `port` came from: the member-install marker, or the built-in
   *  default because the marker records no port (detail says so). */
  portSource?: 'marker' | 'default';
  /** Set by the probe that replaced an unmarked (full) install with a member
   *  install (fleet_install "replace-full"): the replaced version, what was
   *  removed or moved, and the timestamped backup directory on the member.
   *  An observation of that probe only; not carried to later probes. */
  replacedFullInstall?: { previousVersion: string; removed: string[]; backupPath: string; notes?: string[] };
  /** Set when a requested apra-fleet install/upgrade on the member did not
   *  happen (any install reason, on available and unavailable statuses): the
   *  exact manual steps, built for the member's OS/shell, to install this
   *  orchestrator's build there by hand (anonymous download URL, SHA-256
   *  check, member-mode install, then update_member). register_member /
   *  update_member print it in a WARNING; register_member still succeeds,
   *  update_member fails the call when fleet_install was requested explicitly. */
  manualInstall?: string;
  /** Set by the probe that installed the signed stable release of the
   *  orchestrator's core (`tag`, e.g. v0.4.4) because no release carries the
   *  exact build (`wantedBuild`); only when the member had no apra-fleet or an
   *  older core. `why` says what was tried. register_member / update_member
   *  print it as a NOTICE. */
  sameCoreFallback?: { tag: string; wantedBuild: string; why: string };
}

export interface GitHubAppConfig {
  appId: string;
  /** The stored PEM file; empty when the key comes from a live secret (privateKeySecret). */
  privateKeyPath: string;
  /** Name of a live secret whose token is the base64 of the PEM: minted at each use, never saved. */
  privateKeySecret?: string;
  installationId: number;
  createdAt: string;
}

export interface FleetGitConfig {
  version: string;
  github?: GitHubAppConfig;
}

export interface TransferResult {
  success: string[];
  failed: { path: string; error: string }[];
}

export interface FleetRegistry {
  version: string;
  agents: Agent[];
}

export interface SSHExecResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface OnboardingState {
  bannerShown: boolean;
  firstMemberRegistered: boolean;
  firstPromptExecuted: boolean;
  multiMemberNudgeShown: boolean;
}
