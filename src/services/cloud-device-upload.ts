/**
 * Cloud device upload (device -> cloud): local members, repositories and
 * persistent secrets go up to the workspace while the owner has unlocked it.
 *
 * Runs only inside the device sync (src/services/cloud-secret-sync.ts), so
 * only on a joined device with cloud.deviceSync=true, and only right after a
 * manifest pull (at start, on a changeSeq difference, and at the periodic
 * pull; see cloud-change-tracker.ts).
 *
 * Cloud contract (device write routes, Bearer device credential):
 *  - Every write answers 403 workspace_locked while the workspace is locked:
 *    a 403 ends the pass, everything stays local, and the next pull tries
 *    again. That 403 is the protection; that nothing is asked while the lock
 *    is known (below) is this device's courtesy. A 429 ends the pass too and the sync backs off before the
 *    next pull.
 *  - A secret VALUE never travels to a locked workspace, not even to be
 *    refused. GET /v1/ws/{id}/bootstrap carries workspace.deviceWrites
 *    {unlocked, until} (until: epoch ms the unlock ends, or null). A pass that
 *    has a value to send (POST or PATCH device/secrets) reads it first, once
 *    per pass, and sends the value only while it says unlocked and `until` has
 *    not passed. A missing or unreadable field counts as locked, so against a
 *    cloud that does not report the lock every value stays local.
 *    Members, their new names and repository URLs are held back in the same way
 *    while the cloud says locked (or `until` has passed). Against a cloud that
 *    does not report the lock, or whose answer could not be read, they are sent
 *    and the cloud decides. What was linked or renamed in the workspace is
 *    still taken over while locked: that only reads.
 *  - POST /v1/ws/{id}/device/members MemberInput (no deviceId, projectId or
 *    repositoryId) -> 201 Member. 409 name_taken/folder_taken/
 *    name_taken_on_device: recorded, not sent again until the member's name
 *    or folder changes. The 409 carries no id, so the member's cloud id is
 *    read from GET /v1/ws/{id}/bootstrap (members of THIS device matched by
 *    work folder, never by name; exactly one match that no other local
 *    member holds, or nothing, logged).
 *    The default member made at join has no LLM, and a folder holds one
 *    member with and one without, so a member with an LLM is not refused
 *    there: it is matched before it is sent (defaultRowFor).
 *  - Member identity: the cloud id goes on the local member record
 *    (Agent.cloudMember, with the device id) and in the upload state, keyed
 *    by the local member id. Everything after that keys on it: a rename is
 *    never re-matched, and secret limits are recorded as local member ids.
 *    That list is cached and read again only after a pull the cloud's
 *    changeSeq or the periodic pull started, or at a new 409 (once per pass).
 *  - POST /v1/ws/{id}/device/repositories {url, vcsProvider, username?} ->
 *    201 (new) or 200 (the URL already exists).
 *  - POST /v1/ws/{id}/device/secrets {name, kind: static, value,
 *    networkPolicy, expiresAt?, members?} -> 201 {id}. 409
 *    name_taken_on_device: this device already holds a cloud secret of that
 *    name. 400: refused (recorded for that local record).
 *  - PATCH /v1/ws/{id}/device/secrets/{sid} {value} -> 200; 403
 *    devices_may_not_update (the owner turned updates off for it).
 *  - POST /v1/ws/{id}/device/secrets/{sid}/value: the read-back.
 *
 * Data-loss rules:
 *  - A local secret is deleted only after the cloud copy was read back by id
 *    through the value route and matched in memory (sha256 + timingSafeEqual),
 *    the id is in the manifest and not detached here, and the local record is
 *    still the one that was uploaded (deleteLocalAfterCloudReceipt). Never on
 *    the 201 alone. Any failure keeps the local copy and logs a name only.
 *  - The pending record (cloud-upload-state.json, ids only) is written before
 *    the POST and again with the id right after the 201, so a crash between
 *    upload and delete never uploads a second copy: the next pass reads back
 *    the recorded id, or finds the entry by name (manifest or 409) and checks
 *    its value before using it.
 *  - Members and repositories upload but are never deleted locally.
 *  - A secret that backs, or once backed, a git credential never uploads
 *    and is never deleted (gitCredentialSecretNames): a sign-in made
 *    from it has no link to a cloud copy, and GitHub App keys stay on the
 *    device. So does any secret whose value holds a PEM private key
 *    (holdsPrivateKey; its name is then recorded in that set).
 *  - Session secrets, live secrets and secrets a live secret uses never
 *    upload; nor does anything that cannot map exactly (a member limit naming
 *    a member the workspace does not have from this device, more than 20
 *    members, a value over 4096 bytes, an expired secret).
 *
 * Collision rule: a cloud secret of the same name that this device did not
 * upload wins; the local copy stays and nothing is written. A cloud secret
 * this device uploaded is rotated (PATCH) when the local record is newer than
 * the cloud's last update; otherwise its value is read back and the local
 * copy removed only when the values match.
 *
 * Values stay in memory; log lines carry names, ids, status codes and error
 * codes only.
 */
import type { Agent } from '../types.js';
import type { DeviceCredentials } from './cloud-device.js';
import type { CloudSecretEntry, CloudSecretStore } from './cloud-secret-store.js';
import { sameJoin } from './cloud-joined.js';
import { defaultMemberFolder } from './cloud-device.js';
import { isCredentialRefusal, logSafe, readJsonCappedResult, type CappedReadFailure } from './cloud-http.js';
import {
  cloudUploadStatePath,
  readUploadState,
  writeUploadState,
  emptyUploadState,
  UploadStateUnreadableError,
  type CloudNetworkPolicy,
  type CloudUploadState,
  type UploadedMember,
} from './cloud-upload-state.js';
import { credentialList, intersectMembers, readGitSecretNames, rememberGitSecretNames, type LocalUploadCandidate } from './credential-store.js';
import { updateAgent } from './registry.js';
import crypto from 'node:crypto';

/** The cloud's static value limit. */
export const MAX_STATIC_VALUE_BYTES = 4096;
/** At most this many member links on a device-created secret. */
export const MAX_SECRET_MEMBERS = 20;
const MAX_UPLOAD_REPLY_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30 * 1000;
const TOKEN_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const MEMBER_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * The default credential-store names for a git token, as the provision_vcs_auth
 * schema and the sprint engine use them. Labels provisioned before the record
 * kept secretNames carry no name, so these stay local too: a wrong guess here
 * only keeps a secret local.
 */
export const DEFAULT_GIT_SECRET_NAMES: readonly string[] = ['bitbucket_api_token', 'azdevops_pat'];

/** A PEM private-key block (PKCS8, RSA, EC, DSA, OPENSSH, ENCRYPTED, ...). */
const PRIVATE_KEY_PEM_RE = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;

/**
 * True when the value holds a PEM private key. A GitHub App private key that
 * setup_git_app read from {{secret.NAME}} before names were recorded is only
 * recognisable this way; such keys stay on the device. Checked in memory only.
 */
export function holdsPrivateKey(value: string): boolean {
  return PRIVATE_KEY_PEM_RE.test(value);
}

/** Every secret name a member's VCS label recorded at provision (VcsCredentialRecord.secretNames). */
export function labelSecretNames(agents: Agent[]): string[] {
  const names = new Set<string>();
  for (const a of agents) {
    for (const rec of Object.values(a.vcsCredentials ?? {})) {
      for (const n of rec?.secretNames ?? []) if (typeof n === 'string') names.add(n);
    }
  }
  return [...names];
}

/**
 * The local secrets that back, or once backed, a git credential: the names
 * labels record now, the persistent git-backing set (provision_vcs_auth and
 * setup_git_app add to it; revoke and member removal never clear it), and
 * the default names. Label names are added to the persistent set first, so
 * a later revoke does not make the secret uploadable. Throws when the set
 * cannot be read or written: the caller then uploads no secret.
 */
export function gitCredentialSecretNames(agents: Agent[]): Set<string> {
  const fromLabels = labelSecretNames(agents);
  rememberGitSecretNames(fromLabels);
  return new Set<string>([...DEFAULT_GIT_SECRET_NAMES, ...fromLabels, ...readGitSecretNames()]);
}
const CLOUD_LLM_PROVIDERS = new Set(['claude', 'codex', 'copilot', 'agy', 'opencode', 'none']);
const CLOUD_GIT_ACCESS = new Set(['read', 'push', 'push+pr', 'admin', 'issues', 'full']);
const CLOUD_VCS = new Set(['github', 'bitbucket', 'azure-devops']);

/** A member of THIS device as the cloud's bootstrap lists it. */
interface CloudMemberRow { id: string; name: string | null; folder: string | null; version: number | null; isDefault: boolean; /** Only a member order links it with a member here. */ ordered: boolean }

const TAKEN_CODES = new Set(['name_taken', 'folder_taken', 'name_taken_on_device']);

/**
 * A work folder as the folder match compares it: forward slashes, no
 * trailing slash, and case-folded for a Windows path (drive letter or UNC),
 * whose file system ignores case.
 */
export function folderKey(p: string): string {
  let s = p.replace(/\\/g, '/');
  if (s.length > 1) s = s.replace(/\/+$/, '');
  return /^[A-Za-z]:\//.test(s) || s.startsWith('//') ? s.toLowerCase() : s;
}

/**
 * At join: the cloud's default member (join's `defaultMember`) is the local
 * member in the default member folder. Its cloud id goes on that member's
 * record right away. Exactly one local member in that folder is linked;
 * several link none (logged loudly); none leaves it to the sync, which links
 * by work folder when the member appears.
 */
export function linkJoinedDefaultMember(
  defaultMemberId: string,
  deviceId: string,
  folder: string,
  deps: { listAgents(): Agent[]; linkMember(localId: string, link: { id: string; deviceId: string }): void; log(msg: string): void; warn(msg: string): void },
): 'linked' | 'none' | 'ambiguous' {
  const want = folderKey(folder);
  const here = deps.listAgents().filter((a) => a.agentType === 'local' && a.workFolder && folderKey(a.workFolder) === want);
  if (here.length === 0) return 'none';
  if (here.length > 1) {
    deps.warn(`The workspace's default member was NOT linked: local members ${here.map((a) => a.friendlyName).join(', ')} share its folder ${folder}, so picking one would be a guess. Member-scoped cloud secrets stay denied to them until only one member uses that folder.`);
    return 'ambiguous';
  }
  deps.linkMember(here[0].id, { id: defaultMemberId, deviceId });
  deps.log(`Linked member ${here[0].friendlyName} to the workspace's default member.`);
  return 'linked';
}

/** The 409 code of a member record refused as already taken and not mapped yet, else null. */
function takenCode(rec: UploadedMember | undefined): string | null {
  if (!rec || rec.cloudId || !rec.refused) return null;
  const code = rec.refused.split(':')[0];
  return TAKEN_CODES.has(code) ? code : null;
}

const LOCKED_LINE = 'cloud upload: the workspace is locked; local secrets, members and repositories stay local until the owner unlocks it';

/** What the sync hands the upload for one pass. */
export interface DeviceUploadContext {
  creds: DeviceCredentials;
  /** True while `creds` is still the join stored on this device, and the sync is switched on. Asked before every request and every local delete. */
  isCurrent(): boolean;
  store: CloudSecretStore;
  /** Pulls the manifest again (after a 409, or when a new id is not listed yet). */
  refreshManifest(): Promise<void>;
  /** True when the pull was started by a changeSeq difference or the periodic pull: the cached workspace member list may be out of date. */
  membersStale?: boolean;
  /**
   * A sync that starts while the server runs: secrets still resolve from this
   * computer only. Called once the members are linked and before a secret goes
   * up, so the cloud's rules apply before any local copy is removed. False:
   * the store did not take over, and the pass stops. When the links cannot be
   * known the pass stops before that.
   */
  ready?(): boolean;
  /** Whether secrets resolve with `store` at this moment. Asked before each secret and each local delete: without it a removed local copy would leave the secret nowhere. */
  inUse?(): boolean;
  /** True once a manifest refresh in this pass got a 429. */
  throttled?(): boolean;
}

/** locked: something waits for the unlock. throttled: a 429 ended the pass; the sync backs off before the next pull. */
export type UploadOutcome = 'done' | 'locked' | 'stopped' | 'throttled';

/** The pass's join, or the switch of the sync, does not hold any more: nothing more is sent with the pass's credential, and nothing is deleted. */
class JoinChangedError extends Error {}

export interface DeviceUploadDeps {
  fetch: typeof fetch;
  log(msg: string): void;
  listLocalSecrets(): { candidates: LocalUploadCandidate[]; skipped: { name: string; reason: string }[] };
  deleteLocal(uploaded: LocalUploadCandidate): 'deleted' | 'changed' | 'gone' | 'bound';
  listAgents(): Agent[];
  /** The member limits of every local secret (default: the credential store). */
  localSecretMembers?(): (string[] | '*')[];
  /** Renames a local member to a name set in the workspace (default: the member registry). */
  renameLocal?(localId: string, name: string): void;
  /** Writes a member's cloud link onto its local record (default: the member registry). */
  linkMember?(localId: string, link: { id: string; deviceId: string }): void;
  /** Whether a member order is being carried out for this cloud member (default: the log of the member orders). */
  orderRuns?(cloudId: string, c: DeviceCredentials): boolean | Promise<boolean>;
  /** Takes the link and the mark of a member order off a local member (default: the member registry). */
  releaseMember?(localId: string): void;
  /** Default cloud-upload-state.json in the data dir. */
  stateFile?: string;
  /**
   * Every good (200) bootstrap reply this upload reads, with the credential
   * it was read with (an authenticated response: HTTPS, device credential,
   * no redirects). The sync stores its command-signing keys. Never fails the pass.
   */
  onBootstrap?(body: Record<string, unknown>, creds: DeviceCredentials): void;
}

/**
 * The workspace lock as one bootstrap reply reported it. `serverTime` and
 * `readAt` (monotonic ms, taken before the request) give the cloud's clock
 * later on, so a wrong device clock never extends an unlock.
 */
export type DeviceWriteLock =
  | { unlocked: true; until: number | null; serverTime: number | null; readAt: number }
  | { unlocked: false; why: 'locked' | 'not_reported' | 'unreadable' };

/** workspace.deviceWrites of a good bootstrap reply. Anything but a well-formed unlock is locked. */
export function readDeviceWriteLock(body: Record<string, unknown>, readAt: number): DeviceWriteLock {
  const dw = (body.workspace as { deviceWrites?: unknown } | null | undefined)?.deviceWrites as { unlocked?: unknown; until?: unknown } | null | undefined;
  if (!dw || typeof dw !== 'object' || typeof dw.unlocked !== 'boolean') return { unlocked: false, why: 'not_reported' };
  if (!dw.unlocked) return { unlocked: false, why: 'locked' };
  if (dw.until !== null && !(typeof dw.until === 'number' && Number.isFinite(dw.until))) return { unlocked: false, why: 'not_reported' };
  const st = body.serverTime;
  return { unlocked: true, until: dw.until, serverTime: typeof st === 'number' && Number.isFinite(st) ? st : null, readAt };
}

/** How old an answer about the lock may be when a value is sent. */
export const LOCK_FRESH_MS = 5 * 1000;

/** False once the lock must be read again. Both clocks are asked: the monotonic one may stand still while the machine sleeps. */
export function lockIsFresh(readAt: { mono: number; wall: number }, mono: number, wall: number): boolean {
  const age = wall - readAt.wall;
  return mono - readAt.mono <= LOCK_FRESH_MS && age >= 0 && age <= LOCK_FRESH_MS;
}

/** True while a value may be sent: unlocked, and its end (by the cloud's clock, else the device's) has not passed. */
export function unlockHolds(lock: DeviceWriteLock, monotonicNow: number, wallNow: number): boolean {
  if (!lock.unlocked) return false;
  if (lock.until === null) return true;
  return (lock.serverTime !== null ? lock.serverTime + (monotonicNow - lock.readAt) : wallNow) < lock.until;
}

type Reply =
  | { kind: 'network' }
  | { kind: 'http'; status: number; body: Record<string, unknown> | null; bodyError?: CappedReadFailure };

function errorOf(r: Reply): { code: string; field?: string } {
  if (r.kind === 'network') return { code: 'network' };
  const e = r.body?.error as { code?: unknown; field?: unknown } | undefined;
  return {
    code: typeof e?.code === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(e.code) ? e.code : `HTTP ${r.status}`,
    ...(typeof e?.field === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(e.field) ? { field: e.field } : {}),
  };
}

function digest(v: string): Buffer {
  return crypto.createHash('sha256').update(v, 'utf8').digest();
}

/** Constant-time equality of two values (compared as sha256 digests, so lengths never leak). */
export function sameValue(a: string, b: string): boolean {
  return crypto.timingSafeEqual(digest(a), digest(b));
}

/**
 * The cloud's repository match key: lowercase host and path, no scheme, no
 * user@, no .git, no trailing slash; scp git@host:org/repo reads as
 * host/org/repo. Null when `url` is not a URL.
 */
export function repositoryKey(url: string): string | null {
  const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(url);
  let host: string;
  let p: string;
  if (scp && !url.includes('://')) {
    host = scp[1];
    p = scp[2];
  } else {
    let u: URL;
    try { u = new URL(url); } catch { return null; }
    if (!u.host) return null;
    host = u.host;
    p = u.pathname;
  }
  p = p.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  if (!p) return null;
  return `${host}/${p}`.toLowerCase();
}

export function providerForHost(host: string): string | undefined {
  const h = host.toLowerCase();
  if (h === 'github.com') return 'github';
  if (h === 'bitbucket.org') return 'bitbucket';
  if (h === 'dev.azure.com' || h.endsWith('.visualstudio.com')) return 'azure-devops';
  return undefined;
}

/**
 * The repository body for a gitRepos entry, or the reason it stays local.
 * Only the location is sent: userinfo (a token as the user name, user:pass@),
 * a query and a fragment are removed from an https/ssh URL, and no username
 * is sent (a URL user name may be a token). An scp-style entry goes up only
 * with the conventional user git@, which carries no secret.
 */
export function repositoryBody(entry: string, vcsProvider: string | undefined): { key: string; body: { url: string; vcsProvider: string } } | { skip: string } {
  if (entry === '*' || !(entry.includes('://') || /^[^@/\s]+@[^:/\s]+:/.test(entry))) return { skip: 'not a URL (an access entry such as owner/repo)' };
  const key = repositoryKey(entry);
  if (!key) return { skip: 'not a URL the cloud can match' };
  let url: string;
  let host: string;
  if (entry.includes('://')) {
    let u: URL;
    try { u = new URL(entry); } catch { return { skip: 'not a URL the cloud can match' }; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:' && u.protocol !== 'ssh:') return { skip: 'not an https or ssh URL' };
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    url = u.toString();
    host = u.host;
  } else {
    const scp = /^([^@/\s]+)@([^:/\s]+):(.+)$/.exec(entry);
    if (!scp || scp[1] !== 'git') return { skip: 'its scp-style URL names a user other than git' };
    if (/[?#]/.test(scp[3])) return { skip: 'not a URL the cloud can match' };
    url = entry;
    host = scp[2];
  }
  const provider = vcsProvider && CLOUD_VCS.has(vcsProvider) ? vcsProvider : providerForHost(host.replace(/:\d+$/, ''));
  if (!provider) return { skip: 'its VCS provider is not known' };
  return { key, body: { url, vcsProvider: provider } };
}

/** The member body for a local member, or the reason it stays local. */
export function memberBody(a: Agent): { body: Record<string, unknown> } | { skip: string } {
  if (a.agentType !== 'local') return { skip: 'it runs on another host' };
  if (!MEMBER_NAME_RE.test(a.friendlyName)) return { skip: 'its name has characters the workspace does not accept' };
  const wf = a.workFolder;
  if (!wf || wf.startsWith('~') || !(wf.startsWith('/') || /^[A-Za-z]:[\\/]/.test(wf) || wf.startsWith('\\\\'))) return { skip: 'its work folder is not an absolute path' };
  const llm = a.llmProvider ?? 'claude';
  if (!CLOUD_LLM_PROVIDERS.has(llm)) return { skip: `its provider ${llm} is not one the workspace accepts` };
  const body: Record<string, unknown> = { friendlyName: a.friendlyName, workFolder: wf, llmProvider: llm };
  if (a.os === 'windows' && a.shell) body.shell = a.shell;
  if (a.unattended !== undefined) body.unattended = a.unattended;
  if (a.gitAccess && CLOUD_GIT_ACCESS.has(a.gitAccess)) body.gitAccess = a.gitAccess;
  if (a.category) body.category = a.category;
  if (a.tags && a.tags.length > 0) body.tags = a.tags.slice(0, 10);
  if (a.codeIntelProvider) body.codeIntelProvider = a.codeIntelProvider;
  if (a.unreservable !== undefined) body.unreservable = a.unreservable;
  if (a.modelTiers && Object.keys(a.modelTiers).length > 0) body.modelTiers = a.modelTiers;
  return { body };
}

/** The cloud policy a local record maps to: a record stored with the removed confirm policy goes up as confirm. */
export function cloudPolicyOf(c: Pick<LocalUploadCandidate, 'network_policy' | 'migratedFrom'>): CloudNetworkPolicy {
  if (c.network_policy === 'deny') return 'deny';
  return c.migratedFrom === 'confirm' ? 'confirm' : 'allow';
}

export interface DeviceUploader {
  /** One pass over members, repositories and secrets. Never throws. */
  run(ctx: DeviceUploadContext): Promise<UploadOutcome>;
}

/** The uploader; holds which reasons were logged, so a reason is logged once per process. */
export function createDeviceUploader(deps: DeviceUploadDeps): DeviceUploader {
  const stateFile = deps.stateFile ?? cloudUploadStatePath();
  const linkMember = deps.linkMember ?? ((localId: string, link: { id: string; deviceId: string }) => { updateAgent(localId, { cloudMember: link }); });
  const logged = new Set<string>();
  /** This device's members as the cloud lists them (bootstrap); null until read. */
  let cloudMembers: CloudMemberRow[] | null = null;
  let cloudMembersStale = true;
  /** The join cloudMembers was read with. */
  let cloudMembersJoin: DeviceCredentials | null = null;
  /** The workspace lock as read in this pass; null until read. */
  let passLock: DeviceWriteLock | null = null;
  let lockReadAt = { mono: 0, wall: 0 };
  /** Something of this pass was held back because the workspace is locked. */
  let heldBack = false;
  /** This pass's DeviceUploadContext.isCurrent. */
  let isCurrent: () => boolean = () => true;
  const requireCurrent = () => { if (!isCurrent()) throw new JoinChangedError(); };
  const once = (key: string, msg: string) => {
    if (logged.has(key)) return;
    logged.add(key);
    deps.log(msg);
  };

  /** This pass's local members: a secret limit is recorded as their ids, read back as their current names. */
  let passAgents: Agent[] = [];
  const idsOfNames = (names: string[] | '*'): string[] | '*' => names === '*' ? '*'
    : names.map((n) => passAgents.find((a) => a.friendlyName === n)?.id).filter((x): x is string => x !== undefined);
  const namesOfIds = (ids: string[] | '*'): string[] | '*' => ids === '*' ? '*'
    : ids.map((id) => passAgents.find((a) => a.id === id)?.friendlyName).filter((x): x is string => x !== undefined);

  /** Set by any 429 in this pass (including read-backs and the bootstrap read); the pass then ends as throttled. */
  let throttledThisPass = false;

  /** One request. Throws JoinChangedError before it, or instead of its reply, once the device was joined again. */
  async function send(c: DeviceCredentials, method: string, route: string, body?: unknown): Promise<Reply> {
    requireCurrent();
    const reply = await request(c, method, route, body);
    requireCurrent();
    return reply;
  }

  async function request(c: DeviceCredentials, method: string, route: string, body?: unknown): Promise<Reply> {
    let res: Response;
    try {
      res = await deps.fetch(`${c.server.replace(/\/+$/, '')}/v1/ws/${encodeURIComponent(c.workspaceId)}${route}`, {
        method,
        headers: { Authorization: `Bearer ${c.credential}`, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      return { kind: 'network' };
    }
    if (res.status === 429) throttledThisPass = true;
    const read = await readJsonCappedResult(res, MAX_UPLOAD_REPLY_BYTES);
    if (!read.ok) return { kind: 'http', status: res.status, body: null, bodyError: read.why };
    const parsed = read.value;
    return { kind: 'http', status: res.status, body: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null };
  }

  /** A reply that ends the whole pass: locked, network, a refused credential, a server error. */
  function passEnd(r: Reply, what: string): UploadOutcome | null {
    if (r.kind === 'network') { deps.log(`cloud upload: ${what} failed (network); everything else stays local until the next pull`); return 'stopped'; }
    if (r.status === 403 && errorOf(r).code === 'workspace_locked') {
      once('locked', LOCKED_LINE);
      return 'locked';
    }
    if (isCredentialRefusal(r.status, errorOf(r).code)) { deps.log(`cloud upload: ${what} refused (${r.status}); stopped`); return 'stopped'; }
    if (r.status === 429) { deps.log(`cloud upload: ${what} failed (HTTP 429); retried after the backoff`); return 'throttled'; }
    // A 403 without a cloud error code is not about this item (for example the gateway's): temporary, like a 5xx.
    if (r.status >= 500 || (r.status === 403 && errorOf(r).code === 'HTTP 403')) { deps.log(`cloud upload: ${what} failed (HTTP ${r.status}); retried at the next pull`); return 'stopped'; }
    return null;
  }

  function save(state: CloudUploadState): boolean {
    try { writeUploadState(state, stateFile); return true; } catch (err: any) {
      deps.log(`cloud upload: could not write ${stateFile} (${err?.code ?? 'error'}); stopped, nothing deleted`);
      return false;
    }
  }

  /** GET bootstrap: hands a good reply to onBootstrap and takes the workspace lock from it. */
  async function readBootstrap(c: DeviceCredentials): Promise<Reply> {
    const readAt = performance.now();
    lockReadAt = { mono: readAt, wall: Date.now() };
    const r = await send(c, 'GET', '/bootstrap');
    const good = r.kind === 'http' && r.status === 200 ? r.body : null;
    passLock = good ? readDeviceWriteLock(good, readAt) : { unlocked: false, why: 'unreadable' };
    if (good && deps.onBootstrap) {
      try { deps.onBootstrap(good, c); } catch (err: any) {
        once(`bootstrap-hook:${err?.code ?? 'error'}`, `cloud upload: the bootstrap reply's command keys could not be stored (${err?.code ?? 'error'}); the previous keys stay`);
      }
    }
    return r;
  }

  /**
   * Asked before every request that carries a secret value, and before its
   * pending record is written (a value that was never sent must not look like
   * a lost reply later). 'send': the workspace is known to be unlocked. 'keep':
   * it is locked or its lock is not known, so the value stays local. Any other
   * answer ends the pass.
   */
  async function valueGate(c: DeviceCredentials): Promise<'send' | 'keep' | UploadOutcome> {
    if (lockUnread()) {
      const r = await readBootstrap(c);
      if (r.kind === 'http' && r.status !== 200) {
        const end = passEnd(r, 'reading the workspace lock');
        if (end) return end;
      }
    }
    const lock = passLock as DeviceWriteLock | null;
    if (lock && unlockHolds(lock, performance.now(), Date.now())) return 'send';
    if (lock && !lock.unlocked && lock.why === 'not_reported') once('lock:not_reported', 'cloud upload: the cloud does not say whether the workspace is unlocked, so no secret value is sent; local secrets stay local');
    else if (lock && !lock.unlocked && lock.why === 'unreadable') once('lock:unreadable', 'cloud upload: could not read whether the workspace is unlocked, so no secret value is sent; local secrets stay local until a later pull reads it');
    else { once('locked', LOCKED_LINE); heldBack = true; }
    return 'keep';
  }

  function lockUnread(): boolean {
    return passLock === null || (passLock.unlocked && !lockIsFresh(lockReadAt, performance.now(), Date.now()));
  }

  /**
   * Asked before a member, a new member name or a repository is sent. 'keep'
   * only when the cloud says that the workspace is locked (or its unlock has
   * ended). A lock that is not reported or could not be read holds nothing back
   * here: the cloud answers the request itself.
   */
  async function itemGate(c: DeviceCredentials): Promise<'send' | 'keep' | 'throttled'> {
    if (lockUnread()) await readBootstrap(c);
    if (throttledThisPass) return 'throttled';
    const lock = passLock as DeviceWriteLock | null;
    if (!lock || (lock.unlocked ? unlockHolds(lock, performance.now(), Date.now()) : lock.why !== 'locked')) return 'send';
    once('locked', LOCKED_LINE);
    heldBack = true;
    return 'keep';
  }

  /** Reads this device's members from the bootstrap route. null (logged) when it cannot be read. */
  async function readCloudMembers(c: DeviceCredentials): Promise<CloudMemberRow[] | null> {
    const r = await readBootstrap(c);
    const rows = r.kind === 'http' && r.status === 200 && Array.isArray(r.body?.members) ? r.body!.members as unknown[] : null;
    if (!rows) {
      const why = r.kind === 'network' ? 'network'
        : r.status !== 200 ? `HTTP ${r.status}`
        : r.bodyError === 'too_large' ? `the reply was larger than ${MAX_UPLOAD_REPLY_BYTES} bytes`
        : r.bodyError === 'unreadable' ? 'the reply was not JSON'
        : 'the reply had no member list';
      once(`bootstrap:${why}`, `cloud upload: could not read the workspace members (${why}); a member the cloud already had stays unmapped, so member-scoped cloud secrets stay denied to it until a later pull reads them`);
      return null;
    }
    const mine: CloudMemberRow[] = [];
    for (const m of rows) {
      if (!m || typeof m !== 'object') continue;
      const o = m as Record<string, unknown>;
      if (o.deviceId !== c.deviceId || typeof o.id !== 'string') continue;
      const name = typeof o.friendlyName === 'string' ? o.friendlyName : typeof o.name === 'string' ? o.name : null;
      const folder = typeof o.workFolder === 'string' ? o.workFolder : typeof o.folder === 'string' ? o.folder : null;
      mine.push({ id: o.id, name, folder, version: typeof o.version === 'number' && Number.isFinite(o.version) ? o.version : null, isDefault: o.isDefault === true, ordered: o.ordered === true });
    }
    cloudMembers = mine;
    cloudMembersStale = false;
    return mine;
  }

  /** Cloud ids more than one local member claims (this pass): none of those members is linked. */
  let conflicted = new Set<string>();

  /** The cloud id a local member claims on this device, if any (the local record first, then the upload state). */
  function claimOf(c: DeviceCredentials, state: CloudUploadState, a: Agent): string | undefined {
    if (a.cloudMember && a.cloudMember.deviceId === c.deviceId && typeof a.cloudMember.id === 'string') return a.cloudMember.id;
    return state.members[a.id]?.cloudId;
  }

  /** The cloud id a local member is linked to: its claim, unless another local member claims the same id. */
  function linkOf(c: DeviceCredentials, state: CloudUploadState, a: Agent): string | undefined {
    const id = claimOf(c, state, a);
    return id !== undefined && !conflicted.has(id) ? id : undefined;
  }

  /**
   * Finds cloud ids claimed by more than one local member (an older version
   * could map two members of one folder to one cloud member). None of them is
   * linked: picking one would hand one member's scope to another. Logged loudly.
   */
  function findConflicts(c: DeviceCredentials, state: CloudUploadState, agents: Agent[]): void {
    const claims = new Map<string, Agent[]>();
    for (const a of agents) {
      const id = claimOf(c, state, a);
      if (id !== undefined) claims.set(id, [...(claims.get(id) ?? []), a]);
    }
    conflicted = new Set();
    for (const [id, who] of claims) {
      if (who.length < 2) continue;
      conflicted.add(id);
      once(`conflict:${id}:${who.map((a) => a.id).sort().join(',')}`, `cloud upload: local members ${who.map((a) => a.friendlyName).join(', ')} all claim workspace member ${logSafe(id)}; NONE of them is linked, so member-scoped cloud secrets are denied to all of them until only one claims it`);
    }
  }

  /** Records a member's cloud id on its local record and in the upload state (keyed by the local id). */
  function link(c: DeviceCredentials, state: CloudUploadState, a: Agent, sig: string, cloudId: string, memberAdded: (cloudId: string, localId: string) => void, seen?: { name: string; version: number }): void {
    const prev = state.members[a.id];
    // What is known of the cloud row's name stays with the same cloud id.
    const known = prev?.cloudId === cloudId ? { ...(prev.cloudName !== undefined ? { cloudName: prev.cloudName } : {}), ...(prev.version !== undefined ? { version: prev.version } : {}), ...(prev.renameRefused ? { renameRefused: prev.renameRefused } : {}) } : {};
    state.members[a.id] = { name: a.friendlyName, sig, cloudId, ...known, ...(seen ? { cloudName: seen.name, version: seen.version } : {}) };
    try { linkMember(a.id, { id: cloudId, deviceId: c.deviceId }); } catch (err: any) {
      once(`link:${a.id}`, `cloud upload: member ${a.friendlyName}: its cloud id could not be written to the member registry (${err?.code ?? 'error'}); the upload state keeps it`);
    }
    a.cloudMember = { id: cloudId, deviceId: c.deviceId };
    memberAdded(cloudId, a.id);
  }

  /**
   * A member the cloud refused as taken, or a member with no cloud id yet:
   * find its cloud id among THIS device's cloud members by work folder (the
   * bootstrap rows are already filtered by deviceId). Never by name: a name
   * is not an identity. Exactly one match that no other local member holds
   * is recorded; none or several keep it unlinked (member-scoped secrets stay
   * denied to it), logged once. Never guesses.
   */
  async function resolveTaken(c: DeviceCredentials, state: CloudUploadState, agents: Agent[], a: Agent, sig: string, code: string, pass: { read: boolean }, fresh: boolean, memberAdded: (cloudId: string, localId: string) => void): Promise<boolean> {
    if ((fresh || cloudMembersStale || cloudMembers === null) && !pass.read) {
      pass.read = true;
      await readCloudMembers(c);
    }
    if (cloudMembers === null) return false;
    const want = folderKey(a.workFolder);
    // A folder that several local members share names none of them.
    const sharing = agents.filter((o) => o.agentType === 'local' && o.workFolder && folderKey(o.workFolder) === want);
    if (sharing.length > 1) {
      once(`unmapped:${a.id}:${code}:shared`, `cloud upload: member ${a.friendlyName} is NOT linked to the workspace (${code}): its work folder is shared by local members ${sharing.map((o) => o.friendlyName).join(', ')}, so a folder match would be a guess. It stays unlinked, so member-scoped cloud secrets stay denied to it`);
      return false;
    }
    const hits = cloudMembers.filter((m) => !m.ordered && m.folder !== null && folderKey(m.folder) === want);
    const holder = hits.length === 1 ? agents.find((o) => o.id !== a.id && claimOf(c, state, o) === hits[0].id) : undefined;
    if (hits.length !== 1 || holder) {
      const why = hits.length === 0 ? 'no member of this device in the workspace has its work folder'
        : hits.length > 1 ? 'more than one member of this device in the workspace has its work folder'
        : `the workspace member with its work folder is already linked to local member ${holder!.friendlyName}`;
      once(`unmapped:${a.id}:${code}:${hits.length === 0 ? 'none' : hits.length > 1 ? 'many' : 'held'}`, `cloud upload: member ${a.friendlyName} is NOT linked to the workspace (${code}): ${why}. It stays unlinked, so member-scoped cloud secrets stay denied to it; the name is never used to match`);
      return false;
    }
    link(c, state, a, sig, hits[0].id, memberAdded, hits[0].name !== null && hits[0].version !== null ? { name: hits[0].name, version: hits[0].version } : undefined);
    deps.log(`cloud upload: member ${a.friendlyName} is already in the workspace on this device (${code}); linked by its work folder`);
    return true;
  }

  /**
   * The cloud's default member (made at join, always without an LLM) for a
   * local member not sent yet: the one cloud member of this device in its work
   * folder, when that is the default one, no other local member uses the
   * folder and none holds the row. The cloud does not refuse a member with an
   * LLM in that folder (a folder holds one of each kind), so sending it would
   * make a second member. Null: not that case, the member is sent.
   */
  function defaultRowFor(c: DeviceCredentials, state: CloudUploadState, agents: Agent[], a: Agent): CloudMemberRow | null {
    if (a.agentType !== 'local' || !a.workFolder) return null;
    const want = folderKey(a.workFolder);
    if (agents.some((o) => o.id !== a.id && o.agentType === 'local' && o.workFolder && folderKey(o.workFolder) === want)) return null;
    const hits = (cloudMembers ?? []).filter((m) => m.folder !== null && folderKey(m.folder) === want);
    if (hits.length !== 1 || !hits[0].isDefault || hits[0].ordered || agents.some((o) => o.id !== a.id && claimOf(c, state, o) === hits[0].id)) return null;
    return hits[0];
  }

  const orderRuns = deps.orderRuns ?? (async (cloudId: string, c: DeviceCredentials): Promise<boolean> => {
    // One that cannot be read may hold a removal that has begun.
    try { const { MemberOrderLog } = await import('./cloud-member-order-log.js'); return new MemberOrderLog(c).ofMember(cloudId).some((e) => e.state === 'applying'); } catch { return true; }
  });
  const releaseMember = deps.releaseMember ?? ((localId: string) => { updateAgent(localId, { cloudMember: undefined, cloudOrder: undefined }); });

  /**
   * Members that an order of the console made, and whose row is gone from the
   * workspace while no order is carried out for them: they were removed there
   * only. From now on they are ordinary members of this device.
   */
  async function releaseOrdered(c: DeviceCredentials, state: CloudUploadState, agents: Agent[], pass: { read: boolean }): Promise<boolean> {
    const gone = (a: Agent): boolean => {
      const o = a.cloudOrder;
      return !!o && o.workspaceId === c.workspaceId && o.deviceId === c.deviceId && cloudMembers !== null && !cloudMembers.some((m) => m.id === o.memberId);
    };
    if (!agents.some((a) => a.cloudOrder)) return true;
    // The list may be from before the order: only one read now counts.
    if ((cloudMembers === null || cloudMembersStale || agents.some(gone)) && !pass.read) {
      pass.read = true;
      if (await readCloudMembers(c) === null) return true;
    }
    if (cloudMembersStale) return true;
    for (const a of agents.filter(gone)) {
      if (await orderRuns(a.cloudOrder!.memberId, c)) continue;
      delete state.members[a.id];
      if (!save(state)) return false;
      try { releaseMember(a.id); } catch (err: any) {
        once(`release:${a.id}`, `cloud upload: member ${a.friendlyName}: its link to the workspace could not be taken off (${err?.code ?? 'error'}); tried again later`);
        continue;
      }
      delete a.cloudMember;
      delete a.cloudOrder;
      deps.log(`cloud upload: member ${a.friendlyName} was removed in the workspace only; it stays on this device as an ordinary member`);
    }
    return true;
  }

  async function uploadMembers(c: DeviceCredentials, state: CloudUploadState, agents: Agent[], memberAdded: (cloudId: string, localId: string) => void): Promise<UploadOutcome> {
    const pass = { read: false };
    if (!await releaseOrdered(c, state, agents, pass)) return 'stopped';
    findConflicts(c, state, agents);
    // One-time link for members an older version mapped: the upload state
    // already holds the cloud id (keyed by the local id), so it goes onto the
    // local record as it is, with no match at all, unless another local
    // member claims the same id (then neither is linked).
    let migrated = false;
    for (const a of agents) {
      const fromState = state.members[a.id]?.cloudId;
      if (!fromState || conflicted.has(fromState) || (a.cloudMember && a.cloudMember.deviceId === c.deviceId)) continue;
      link(c, state, a, state.members[a.id].sig, fromState, memberAdded);
      migrated = true;
    }
    // The local record wins over the upload state (written by an older run or lost).
    for (const a of agents) {
      const id = linkOf(c, state, a);
      if (id && state.members[a.id]?.cloudId !== id) {
        state.members[a.id] = { name: a.friendlyName, sig: `${a.friendlyName}\n${a.workFolder}`, cloudId: id };
        migrated = true;
      }
    }
    if (migrated && !save(state)) return 'stopped';
    // Members refused as taken earlier: map them first (a read, so it works while locked too).
    for (const a of agents) {
      const sig = `${a.friendlyName}\n${a.workFolder}`;
      const rec = state.members[a.id];
      const code = takenCode(rec);
      if (!code || rec!.sig !== sig) continue;
      if (await resolveTaken(c, state, agents, a, sig, code, pass, false, memberAdded)) { if (!save(state)) return 'stopped'; continue; }
      // The row that had the folder or the name is gone: sent again below.
      if (rec!.takenBy !== undefined && cloudMembers !== null && !cloudMembersStale && !cloudMembers.some((m) => m.id === rec!.takenBy)) {
        delete state.members[a.id];
        if (!save(state)) return 'stopped';
      }
    }
    for (const a of agents) {
      const sig = `${a.friendlyName}\n${a.workFolder}`;
      const rec = state.members[a.id];
      // A linked member is never sent or matched again: a rename keeps its link.
      if (linkOf(c, state, a) || (rec && rec.sig === sig)) continue;
      if (a.agentType === 'local') {
        if ((cloudMembersStale || cloudMembers === null) && !pass.read) {
          pass.read = true;
          await readCloudMembers(c);
          if (throttledThisPass) return 'throttled';
        }
        const row = defaultRowFor(c, state, agents, a);
        if (row) {
          link(c, state, a, sig, row.id, memberAdded, row.name !== null && row.version !== null ? { name: row.name, version: row.version } : undefined);
          deps.log(`cloud upload: member ${a.friendlyName} is the workspace's default member of this device; linked by its work folder`);
          if (!save(state)) return 'stopped';
          continue;
        }
        // Sending it unchecked could make a second member for good: it waits for a readable list.
        if (cloudMembers === null && a.workFolder && folderKey(a.workFolder) === folderKey(defaultMemberFolder())) {
          once(`default-unread:${a.id}`, `cloud upload: member ${a.friendlyName} is in the default member folder and the workspace members could not be read; it is sent or linked at a later pull`);
          continue;
        }
      }
      const mb = memberBody(a);
      if ('skip' in mb) { once(`member:${a.id}:${mb.skip}`, `cloud upload: member ${a.friendlyName} stays local: ${mb.skip}`); continue; }
      const gate = await itemGate(c);
      if (gate === 'throttled') return gate;
      // Held back; the next member may still be the default one, which is only linked.
      if (gate === 'keep') continue;
      const r = await send(c, 'POST', '/device/members', mb.body);
      const end = passEnd(r, `member ${a.friendlyName}`);
      if (end) return end;
      if (r.kind !== 'http') return 'stopped';
      const id = r.body?.id;
      if ((r.status === 201 || r.status === 200) && typeof id === 'string') {
        const v = r.body?.version;
        const n = r.body?.friendlyName;
        link(c, state, a, sig, id, memberAdded, typeof v === 'number' ? { name: typeof n === 'string' ? n : a.friendlyName, version: v } : undefined);
        deps.log(`cloud upload: member ${a.friendlyName} added to the workspace (it stays on this device)`);
      } else {
        const e = errorOf(r);
        state.members[a.id] = { name: a.friendlyName, sig, refused: e.field ? `${e.code}:${e.field}` : e.code };
        deps.log(`cloud upload: member ${a.friendlyName} was not added (${e.code}${e.field ? `, field ${e.field}` : ''}); it stays local`);
        const code = r.status === 409 ? takenCode(state.members[a.id]) : null;
        if (code && !await resolveTaken(c, state, agents, a, sig, code, pass, true, memberAdded)) {
          const by = cloudMembers?.find((m) => m.ordered && ((m.folder !== null && folderKey(m.folder) === folderKey(a.workFolder)) || m.name?.toLowerCase() === a.friendlyName.toLowerCase()));
          if (by) state.members[a.id].takenBy = by.id;
        }
      }
      if (!save(state)) return 'stopped';
    }
    return syncNames(c, state, agents, pass);
  }

  /** Renames a local member (a dashboard rename arriving here). */
  const renameLocal = deps.renameLocal ?? ((localId: string, name: string) => { updateAgent(localId, { friendlyName: name }); });
  /** The member limits of every local secret (session and persistent). */
  const listLocalSecretMembers = deps.localSecretMembers ?? (() => credentialList().map((s) => s.allowedMembers ?? '*'));

  /**
   * Member names, both ways, keyed by the cloud member id (never matched by
   * name). Per linked member the upload state holds the cloud name and the
   * row version it belongs to:
   *  - a cloud row with a higher version and another name is a dashboard
   *    rename: applied to the local member (last write wins on version), and
   *    recorded, so it is never sent back;
   *  - a local name that differs from the recorded cloud name is a local
   *    rename: PATCH device/members/{id} {version, friendlyName}. 409 stale
   *    re-reads `current` and retries (bounded); a concurrent dashboard rename
   *    in `current` wins. 409 name_taken or in_use keeps the local name and is
   *    reported, not sent again until the local name changes; never suffixed.
   *    While the workspace is locked it waits for a later pass.
   * Unlinked members are never sent.
   */
  async function syncNames(c: DeviceCredentials, state: CloudUploadState, agents: Agent[], pass: { read: boolean }): Promise<UploadOutcome> {
    const linked = agents.filter((a) => a.agentType === 'local' && linkOf(c, state, a) !== undefined && state.members[a.id]?.cloudId === linkOf(c, state, a));
    if (linked.length === 0) return 'done';
    // The cloud's rows: after a change marker (a dashboard rename moves it), or once for a member with no known version.
    const unknown = linked.some((a) => state.members[a.id].version === undefined);
    if ((cloudMembersStale || cloudMembers === null || unknown) && !pass.read) {
      pass.read = true;
      await readCloudMembers(c);
    }
    let changed = false;
    for (const a of linked) {
      const rec = state.members[a.id];
      const row = cloudMembers?.find((m) => m.id === rec.cloudId);
      if (row && row.name !== null && row.version !== null && (rec.version === undefined || row.version > rec.version)) {
        // First sight (no recorded cloud name, as after an upgrade): the local name wins and goes up.
        if (rec.cloudName !== undefined && row.name !== rec.cloudName && row.name !== a.friendlyName) {
          // A failed registry write records nothing, so the old local name is not sent back over it.
          if (applyCloudName(state, agents, a, row.name) === 'failed') continue;
        }
        rec.cloudName = row.name;
        rec.version = row.version;
        changed = true;
      }
    }
    if (changed && !save(state)) return 'stopped';
    for (const a of linked) {
      const rec = state.members[a.id];
      if (rec.cloudName === undefined || rec.version === undefined || rec.cloudName === a.friendlyName) continue;
      if (rec.renameRefused && rec.renameRefused.name === a.friendlyName) continue;
      if (!MEMBER_NAME_RE.test(a.friendlyName)) { once(`rename:${a.id}:${a.friendlyName}:invalid`, `cloud upload: member ${a.friendlyName}: the new name has characters the workspace does not accept; the workspace keeps ${rec.cloudName}`); continue; }
      const gate = await itemGate(c);
      if (gate === 'throttled') return gate;
      if (gate === 'keep') break;
      const out = await patchName(c, state, agents, a);
      if (out !== 'done') return out;
    }
    return 'done';
  }

  /** Member names local secrets limit themselves to (lower case): a rename into or out of one would move a local secret. */
  function localSecretMemberNames(): Set<string> {
    const out = new Set<string>();
    try {
      for (const s of listLocalSecretMembers()) if (s !== '*') for (const m of s) out.add(m.toLowerCase());
    } catch { /* unreadable: refuse every rename below */ out.add('*'); }
    return out;
  }

  /**
   * Applies a workspace rename to the local member. Refused (the local name
   * stays, recorded so it is not sent back, and reported) when another member
   * here has that name, the name is not valid here, or the old or new name is
   * in a local secret's member limit: local limits name members, so a rename
   * by a workspace actor must not move a local secret to another member.
   */
  function applyCloudName(state: CloudUploadState, agents: Agent[], a: Agent, name: string): 'applied' | 'refused' | 'failed' {
    const rec = state.members[a.id];
    const clash = agents.find((o) => o.id !== a.id && o.friendlyName.toLowerCase() === name.toLowerCase());
    const limited = localSecretMemberNames();
    const scoped = limited.has('*') || limited.has(a.friendlyName.toLowerCase()) || limited.has(name.toLowerCase());
    if (clash || !MEMBER_NAME_RE.test(name) || scoped) {
      rec.renameRefused = { name: a.friendlyName, code: clash ? 'local_name_taken' : !MEMBER_NAME_RE.test(name) ? 'invalid_name' : 'local_secret_scope' };
      const why = clash ? `${clash.agentType === 'local' ? 'local' : 'registered'} member ${clash.friendlyName} already has that name`
        : !MEMBER_NAME_RE.test(name) ? 'that name is not valid here'
        : `a local secret's member limit names ${limited.has(a.friendlyName.toLowerCase()) ? a.friendlyName : logSafe(name)}, and renaming would move that secret to another member. Rename it here with update_member (and adjust the secret's members) to apply it`;
      deps.log(`cloud upload: member ${a.friendlyName} was renamed to ${logSafe(name)} in the workspace, but ${why}; the local name stays and is not sent back`);
      return 'refused';
    }
    const was = a.friendlyName;
    try { renameLocal(a.id, name); } catch (err: any) {
      deps.log(`cloud upload: member ${was}: the workspace rename to ${logSafe(name)} could not be written to the member registry (${err?.code ?? 'error'}); tried again at the next change`);
      return 'failed';
    }
    deps.log(`cloud upload: member ${was} was renamed to ${name} in the workspace; renamed here too`);
    a.friendlyName = name;
    rec.name = name;
    rec.sig = `${name}\n${a.workFolder}`;
    delete rec.renameRefused;
    return 'applied';
  }

  const RENAME_STALE_RETRIES = 3;

  /** Sends a local rename by cloud id, re-reading on 409 stale (bounded). */
  async function patchName(c: DeviceCredentials, state: CloudUploadState, agents: Agent[], a: Agent): Promise<UploadOutcome> {
    const rec = state.members[a.id];
    for (let attempt = 0; attempt <= RENAME_STALE_RETRIES; attempt++) {
      const r = await send(c, 'PATCH', `/device/members/${encodeURIComponent(rec.cloudId as string)}`, { version: rec.version, friendlyName: a.friendlyName });
      const end = passEnd(r, `member ${a.friendlyName} rename`);
      if (end) return end;
      if (r.kind !== 'http') return 'stopped';
      if (r.status === 200) {
        const v = r.body?.version;
        const sent = a.friendlyName;
        const stored = typeof r.body?.friendlyName === 'string' ? r.body.friendlyName as string : sent;
        rec.cloudName = stored;
        rec.version = typeof v === 'number' ? v : (rec.version as number) + 1;
        delete rec.renameRefused;
        deps.log(`cloud upload: member ${sent} renamed in the workspace too${stored !== sent ? ` (stored there as ${logSafe(stored)})` : ''}`);
        // The workspace stored another spelling: that is its word. Applied here
        // (or, when refused, recorded), so the next pass finds no difference and
        // sends nothing; otherwise every pass would PATCH again.
        if (stored !== sent && applyCloudName(state, agents, a, stored) === 'failed') rec.renameRefused = { name: sent, code: 'normalised' };
        return save(state) ? 'done' : 'stopped';
      }
      const e = errorOf(r);
      if (r.status === 409 && e.code === 'stale') {
        const cur = (r.body?.error as { current?: { friendlyName?: unknown; version?: unknown } } | undefined)?.current;
        if (!cur || typeof cur.version !== 'number' || typeof cur.friendlyName !== 'string') break;
        // A dashboard rename in between wins (it is the later write).
        if (cur.friendlyName !== rec.cloudName && cur.friendlyName !== a.friendlyName) {
          if (applyCloudName(state, agents, a, cur.friendlyName) !== 'failed') {
            rec.version = cur.version;
            rec.cloudName = cur.friendlyName;
          } else {
            // The registry could not take the workspace's newer name: the local
            // name is not sent again over it (no PATCH per pass); the row is
            // applied again at the next change marker, which clears this.
            rec.renameRefused = { name: a.friendlyName, code: 'registry_write_failed' };
          }
          return save(state) ? 'done' : 'stopped';
        }
        rec.version = cur.version;
        if (cur.friendlyName === a.friendlyName) { rec.cloudName = cur.friendlyName; return save(state) ? 'done' : 'stopped'; }
        continue;
      }
      // An order for this member is open: it passes, and the name is sent at a later pull.
      if (r.status === 409 && e.code === 'member.order-open') return 'done';
      if (r.status === 409 && (e.code === 'name_taken' || e.code === 'in_use')) {
        rec.renameRefused = { name: a.friendlyName, code: e.code };
        save(state);
        deps.log(`cloud upload: member ${a.friendlyName} was NOT renamed in the workspace (${e.code}${e.code === 'in_use' ? ': it is a project supervisor, holds a reservation or an open workflow names it' : ': another member of the workspace has that name'}); the workspace keeps ${rec.cloudName}. The local name stays; rename it again to retry`);
        return 'done';
      }
      once(`rename:${a.id}:${a.friendlyName}:${e.code}`, `cloud upload: member ${a.friendlyName} rename refused (${r.status} ${e.code}); the workspace keeps ${rec.cloudName}`);
      rec.renameRefused = { name: a.friendlyName, code: e.code };
      save(state);
      return 'done';
    }
    once(`rename:${a.id}:${a.friendlyName}:stale`, `cloud upload: member ${a.friendlyName}: the workspace member kept changing during the rename; tried again at the next pass`);
    return save(state) ? 'done' : 'stopped';
  }

  async function uploadRepositories(c: DeviceCredentials, state: CloudUploadState, agents: Agent[]): Promise<UploadOutcome> {
    for (const a of agents) {
      for (const entry of a.gitRepos ?? []) {
        const rb = repositoryBody(entry, a.vcsProvider);
        if ('skip' in rb) {
          if (entry !== '*') once(`repo:${a.id}:${entry}`, `cloud upload: a repository of member ${a.friendlyName} stays local: ${rb.skip}`);
          continue;
        }
        if (state.repositories[rb.key]) continue;
        const gate = await itemGate(c);
        if (gate === 'throttled') return gate;
        if (gate === 'keep') return 'done';
        const r = await send(c, 'POST', '/device/repositories', rb.body);
        const end = passEnd(r, `repository ${rb.key}`);
        if (end) return end;
        if (r.kind !== 'http') return 'stopped';
        const id = r.body?.id;
        if ((r.status === 201 || r.status === 200) && typeof id === 'string') {
          state.repositories[rb.key] = { cloudId: id };
          deps.log(`cloud upload: repository ${rb.key} ${r.status === 201 ? 'added to' : 'already in'} the workspace`);
        } else {
          const e = errorOf(r);
          state.repositories[rb.key] = { refused: e.code };
          deps.log(`cloud upload: repository ${rb.key} was not added (${e.code}); it stays local`);
        }
        if (!save(state)) return 'stopped';
      }
    }
    return 'done';
  }

  type ReadBack = 'match' | 'mismatch' | 'failed' | 'gone';

  /** Reads cloud secret `id` back through the value route and compares it with `plaintext` in memory. */
  async function readBack(c: DeviceCredentials, ctx: DeviceUploadContext, id: string, plaintext: string): Promise<ReadBack> {
    const r = await send(c, 'POST', `/device/secrets/${encodeURIComponent(id)}/value`);
    if (r.kind !== 'http') return 'failed';
    if (r.status === 404) return 'gone';
    if (r.status !== 200 || !r.body) return 'failed';
    const { kind, value, valueVersion } = r.body as { kind?: unknown; value?: unknown; valueVersion?: unknown };
    if (kind !== 'static' || typeof value !== 'string') return 'failed';
    if (!sameValue(value, plaintext)) return 'mismatch';
    if (typeof valueVersion === 'number') ctx.store.setValue(id, valueVersion, value);
    return 'match';
  }

  /** The manifest entries of `name`, pulling again once when `wantId` (or any entry) is not listed. */
  async function entriesNamed(ctx: DeviceUploadContext, name: string, wantId?: string): Promise<{ entry: CloudSecretEntry; detached: boolean }[]> {
    let hits = ctx.store.manifestNamed(name);
    const missing = wantId ? !hits.some((h) => h.entry.id === wantId) : hits.length === 0;
    if (missing) {
      await ctx.refreshManifest();
      hits = ctx.store.manifestNamed(name);
    }
    return hits;
  }

  /**
   * The receipt: `id` is listed for this device (not detached), its value
   * reads back equal, the policy it went up with is recorded, and only then
   * is the local copy removed (if it is still the record that was uploaded).
   */
  async function confirmAndDelete(c: DeviceCredentials, ctx: DeviceUploadContext, state: CloudUploadState, cand: LocalUploadCandidate, id: string): Promise<UploadOutcome | 'kept'> {
    const p = state.secrets.pending[cand.name];
    // Pulls again when the id is not listed yet (index lag).
    await entriesNamed(ctx, cand.name, id);
    const rb = await readBack(c, ctx, id, cand.plaintext);
    if (rb !== 'match') {
      deps.log(`cloud upload: secret ${cand.name} (cloud id ${logSafe(id)}) read-back ${rb === 'mismatch' ? 'did not match; this value is not checked again' : rb === 'gone' ? 'found no secret' : 'failed; checked again at the next pull'}; the local copy stays`);
      if (rb === 'gone') { delete state.secrets.pending[cand.name]; delete state.secrets.uploaded[id]; save(state); }
      if (rb === 'mismatch') { state.secrets.failed[cand.name] = { createdAt: cand.created_at, code: 'read_back_mismatch' }; save(state); }
      return 'kept';
    }
    // Checked after the last await, so nothing changes before the delete: the
    // cloud copy must be the one usable copy of this name here. Not listed,
    // detached here, or two of the name: deleting would leave no usable copy.
    requireCurrent();
    const now = ctx.store.manifestNamed(cand.name);
    const hit = now.find((h) => h.entry.id === id);
    if (!hit) { deps.log(`cloud upload: secret ${cand.name} (cloud id ${logSafe(id)}) is not listed for this device yet; the local copy stays and is checked again at the next pull`); return 'kept'; }
    if (hit?.detached) { once(`det:${cand.name}:${id}`, `cloud upload: secret ${cand.name} (cloud id ${logSafe(id)}) is detached on this device; the local copy stays`); return 'kept'; }
    if (now.length > 1) { once(`amb:${cand.name}`, `cloud upload: secret ${cand.name}: the manifest lists two cloud secrets of that name for this device; refusing both, the local copy stays`); return 'kept'; }
    // The limit the secret resolves with once the local copy is gone: never
    // looser than the local record or what was recorded before (a rotation
    // carries no policy to the cloud, so this record is where it lives).
    const prev = state.secrets.uploaded[id];
    let networkPolicy = stricter(cloudPolicyOf(cand), p?.networkPolicy ?? 'allow');
    // Recorded limits are local member ids (current names here), so a member
    // renamed since keeps its place; a removed member drops out (fewer, never more).
    let members = intersectMembers(cand.allowedMembers, p ? (p.memberIds !== undefined ? namesOfIds(p.memberIds) : p.members) : '*');
    if (prev) { networkPolicy = stricter(networkPolicy, prev.networkPolicy); members = intersectMembers(members, prev.memberIds !== undefined ? namesOfIds(prev.memberIds) : prev.members); }
    const own = p?.cloudId === id ? p.own === true : prev?.own === true;
    const rec = { name: cand.name, networkPolicy, members, memberIds: idsOfNames(members), ...(own ? { own: true } : {}) };
    state.secrets.uploaded[id] = rec;
    ctx.store.rememberUploaded(id, rec);
    if (!save(state)) return 'stopped';
    let gone: ReturnType<DeviceUploadDeps['deleteLocal']>;
    requireCurrent();
    if (ctx.inUse && !ctx.inUse()) return notInUse();
    try { gone = deps.deleteLocal(cand); } catch (err: any) {
      deps.log(`cloud upload: secret ${cand.name}: the local copy could not be removed (${err?.code ?? 'error'}); it stays`);
      return 'kept';
    }
    if (gone === 'deleted' || gone === 'gone') {
      delete state.secrets.pending[cand.name];
      delete state.secrets.failed[cand.name];
      if (!save(state)) return 'stopped';
      if (gone === 'deleted') deps.log(`cloud upload: secret ${cand.name} is in the workspace (cloud id ${logSafe(id)}, read back and matched); the local copy was removed`);
      return 'done';
    }
    deps.log(`cloud upload: secret ${cand.name} changed locally during the upload; the local copy stays and goes up at the next pull`);
    return 'kept';
  }

  function notInUse(): UploadOutcome {
    deps.log('cloud upload: secrets do not resolve with the cloud store now; stopped, and the local copies stay');
    return 'stopped';
  }

  async function uploadSecret(c: DeviceCredentials, ctx: DeviceUploadContext, state: CloudUploadState, cand: LocalUploadCandidate, memberIds: Map<string, string>): Promise<UploadOutcome | 'kept'> {
    const name = cand.name;
    const failed = state.secrets.failed[name];
    if (failed && failed.createdAt === cand.created_at) return 'kept';
    if (!TOKEN_NAME_RE.test(name)) { once(`skip:${name}:name`, `cloud upload: secret ${name} stays local: its name is not a valid secret name`); return 'kept'; }
    if (Buffer.byteLength(cand.plaintext, 'utf8') > MAX_STATIC_VALUE_BYTES) { once(`skip:${name}:size`, `cloud upload: secret ${name} stays local: its value is over ${MAX_STATIC_VALUE_BYTES} bytes`); return 'kept'; }
    let members: string[] | undefined;
    if (cand.allowedMembers !== '*') {
      if (cand.allowedMembers.length > MAX_SECRET_MEMBERS) { once(`skip:${name}:many`, `cloud upload: secret ${name} stays local: it names more than ${MAX_SECRET_MEMBERS} members`); return 'kept'; }
      if (cand.allowedMembers.length === 0) { once(`skip:${name}:none`, `cloud upload: secret ${name} stays local: it allows no member`); return 'kept'; }
      const unmapped = cand.allowedMembers.filter((m) => !memberIds.has(m));
      if (unmapped.length > 0) { once(`skip:${name}:unmapped:${unmapped.join(',')}`, `cloud upload: secret ${name} stays local: member ${unmapped.join(', ')} is not in the workspace from this device`); return 'kept'; }
      members = cand.allowedMembers.map((m) => memberIds.get(m) as string);
    }
    const policy = cloudPolicyOf(cand);
    let pending = state.secrets.pending[name];
    // A POST of this very record sent in an earlier pass whose 201 never came
    // back (crash or lost reply): a same-named entry that reads back equal is
    // that upload, so it is this device's own. A 409 for this pass's own POST
    // is someone else's secret (it existed first) and is never taken over.
    const earlierPost = !!pending && pending.op === 'post' && !pending.cloudId && pending.createdAt === cand.created_at;
    // Only a cloud secret this device created (its own 201) is updated from here.
    const uploadedId = (id: string) => (pending?.cloudId === id && pending.own === true) || state.secrets.uploaded[id]?.own === true;

    // An existing cloud secret of this name for this device.
    let hits = ctx.store.manifestNamed(name);
    if (pending?.cloudId && !hits.some((h) => h.entry.id === pending!.cloudId)) hits = await entriesNamed(ctx, name, pending.cloudId);
    for (let round = 0; round < 2; round++) {
      if (hits.length > 1) { once(`amb:${name}`, `cloud upload: secret ${name}: the manifest lists two cloud secrets of that name for this device; refusing both, the local copy stays`); return 'kept'; }
      if (hits.length === 1) {
        const { entry, detached } = hits[0];
        if (detached) { once(`det:${name}:${entry.id}`, `cloud upload: secret ${name} stays local: a cloud secret of that name is detached on this device`); return 'kept'; }
        const localMs = new Date(cand.created_at).getTime();
        if (uploadedId(entry.id)) {
          const sameRecord = pending?.cloudId === entry.id && pending.createdAt === cand.created_at;
          // A rotation not yet read back (lost reply, network error) is sent again.
          if ((!sameRecord && localMs > entry.updatedAt) || (sameRecord && pending?.op === 'patch')) {
            // Rotation of a secret this device uploaded: the later write wins.
            const gate = await valueGate(c);
            if (gate !== 'send') return gate === 'keep' ? 'kept' : gate;
            state.secrets.pending[name] = { createdAt: cand.created_at, cloudId: entry.id, networkPolicy: policy, members: cand.allowedMembers, memberIds: idsOfNames(cand.allowedMembers), op: 'patch', own: true };
            if (!save(state)) return 'stopped';
            const r = await send(c, 'PATCH', `/device/secrets/${encodeURIComponent(entry.id)}`, { value: cand.plaintext });
            const end = passEnd(r, `secret ${name} update`);
            if (end) return end;
            if (r.kind !== 'http') return 'stopped';
            if (r.status === 404) {
              delete state.secrets.uploaded[entry.id];
              delete state.secrets.pending[name];
              save(state);
              deps.log(`cloud upload: secret ${name} (cloud id ${logSafe(entry.id)}) is gone from the workspace; the local copy stays`);
              return 'kept';
            }
            if (r.status !== 200) {
              const e = errorOf(r);
              state.secrets.failed[name] = { createdAt: cand.created_at, code: e.code };
              save(state);
              deps.log(e.code === 'devices_may_not_update'
                ? `cloud upload: secret ${name}: the workspace owner turned off device updates for it; the newer local copy stays and is not sent again`
                : `cloud upload: secret ${name} update refused (${e.code}); the local copy stays`);
              return 'kept';
            }
          } else if (!sameRecord) {
            state.secrets.pending[name] = { createdAt: cand.created_at, cloudId: entry.id, networkPolicy: policy, members: cand.allowedMembers, memberIds: idsOfNames(cand.allowedMembers), own: true };
            if (!save(state)) return 'stopped';
          }
          return confirmAndDelete(c, ctx, state, cand, entry.id);
        }
        if (pending && !pending.cloudId && pending.createdAt === cand.created_at) {
          // The cloud copy of this name wins (409 name_taken_on_device). It is
          // this device's own only when it is the answer to an earlier pass's
          // POST (earlierPost); otherwise it is never updated from here. The
          // local copy goes only when that cloud copy reads back equal, and the
          // local limits stay recorded for it, so nothing is lost or loosened.
          const rb = await readBack(c, ctx, entry.id, cand.plaintext);
          if (rb === 'match') {
            state.secrets.pending[name] = { ...pending, cloudId: entry.id, own: earlierPost };
            if (!save(state)) return 'stopped';
            return confirmAndDelete(c, ctx, state, cand, entry.id);
          }
          if (rb === 'failed') { deps.log(`cloud upload: secret ${name}: read-back of cloud id ${logSafe(entry.id)} failed; the local copy stays`); return 'kept'; }
        }
        // A cloud secret of this name that this device did not upload wins. The
        // local copy stays; this record is not checked again (a new local value is).
        delete state.secrets.pending[name];
        state.secrets.failed[name] = { createdAt: cand.created_at, code: 'name_held_in_cloud' };
        save(state);
        deps.log(`cloud upload: secret ${name} stays local: this device already holds a cloud secret of that name (cloud id ${logSafe(entry.id)}), which wins`);
        return 'kept';
      }
      if (round === 1) break;

      // No cloud secret of this name is listed: upload a new one.
      const gate = await valueGate(c);
      if (gate !== 'send') return gate === 'keep' ? 'kept' : gate;
      pending = { createdAt: cand.created_at, networkPolicy: policy, members: cand.allowedMembers, memberIds: idsOfNames(cand.allowedMembers), op: 'post' };
      state.secrets.pending[name] = pending;
      if (!save(state)) return 'stopped';
      const body: Record<string, unknown> = { name, kind: 'static', value: cand.plaintext, networkPolicy: policy };
      if (cand.expiresAt) body.expiresAt = new Date(cand.expiresAt).getTime();
      if (members) body.members = members;
      const r = await send(c, 'POST', '/device/secrets', body);
      const end = passEnd(r, `secret ${name}`);
      if (end) return end;
      if (r.kind !== 'http') return 'stopped';
      const id = r.body?.id;
      if (r.status === 201 && typeof id === 'string') {
        const sentPolicy = r.body?.networkPolicy;
        pending = { ...pending, cloudId: id, own: true, ...(sentPolicy === 'allow' || sentPolicy === 'confirm' || sentPolicy === 'deny' ? { networkPolicy: stricter(policy, sentPolicy) } : {}) };
        state.secrets.pending[name] = pending;
        if (!save(state)) return 'stopped';
        return confirmAndDelete(c, ctx, state, cand, id);
      }
      if (r.status === 409) {
        // The device already holds a cloud secret of this name; it wins. Find it by name.
        hits = await entriesNamed(ctx, name);
        if (hits.length === 0) { deps.log(`cloud upload: secret ${name}: the workspace says this device holds a secret of that name, but it is not listed yet; the local copy stays`); return 'kept'; }
        continue;
      }
      const e = errorOf(r);
      delete state.secrets.pending[name];
      state.secrets.failed[name] = { createdAt: cand.created_at, code: e.field ? `${e.code}:${e.field}` : e.code };
      save(state);
      deps.log(`cloud upload: secret ${name} was refused (${e.code}${e.field ? `, field ${e.field}` : ''}); the local copy stays and this value is not sent again`);
      return 'kept';
    }
    return 'kept';
  }

  async function run(ctx: DeviceUploadContext): Promise<UploadOutcome> {
    const c = ctx.creds;
    // Duplicate detection needs the manifest: no manifest, no write.
    if (!ctx.store.manifestKnown()) return 'stopped';
    throttledThisPass = false;
    heldBack = false;
    passLock = null;
    isCurrent = () => ctx.isCurrent();
    // Members read for another join are not this workspace's.
    if (!sameJoin(cloudMembersJoin, c)) { cloudMembers = null; cloudMembersStale = true; cloudMembersJoin = c; }
    try {
      let state = readUploadState(stateFile);
      const binding = { deviceId: c.deviceId, workspaceId: c.workspaceId };
      if (state.binding && (state.binding.deviceId !== binding.deviceId || state.binding.workspaceId !== binding.workspaceId)) {
        // A re-join: nothing recorded for the old device or workspace applies here.
        deps.log('cloud upload: the upload state belongs to another device or workspace (a re-join); it starts over for this one');
        state = emptyUploadState();
        ctx.store.forgetUploaded();
      }
      if (!state.binding) {
        state.binding = binding;
        if (!save(state)) return 'stopped';
      }
      if (ctx.membersStale) cloudMembersStale = true;
      let agents: Agent[];
      // Without the member list no link and no git-backing secret is known: no pass, and the links that are known stay.
      try { agents = deps.listAgents(); } catch {
        deps.log('cloud upload: the member list of this computer could not be read; nothing is sent until the next pull');
        return 'stopped';
      }
      passAgents = agents;
      let out = await uploadMembers(c, state, agents, (id, localId) => ctx.store.rememberMember(id, localId));
      // Only members that still exist here keep their cloud id (a removed
      // member's id names nobody). Keyed by the local id: a rename keeps it.
      const live = new Map<string, string>();
      for (const a of agents) {
        const id = linkOf(c, state, a);
        if (id) live.set(id, a.id);
      }
      ctx.store.replaceMembers(live);
      // Limits recorded by an older version as names become local ids once.
      let converted = false;
      for (const [id, u] of Object.entries(state.secrets.uploaded)) {
        if (u.memberIds !== undefined) continue;
        state.secrets.uploaded[id] = { ...u, memberIds: idsOfNames(u.members) };
        ctx.store.rememberUploaded(id, state.secrets.uploaded[id]);
        converted = true;
      }
      if (converted && !save(state)) return 'stopped';
      if (ctx.ready && (out === 'done' || out === 'locked')) {
        // A member without a known link would be denied the secrets limited to it.
        const without = agents.filter((a) => a.agentType === 'local' && !linkOf(c, state, a));
        const unlinked = without.map((a) => a.friendlyName);
        // Not every pass reads the list (a member refused before is not sent again). One the
        // workspace has already is linked with the list: its read failed just now, the next try has it.
        if (cloudMembers === null && unlinked.length > 0 && !without.some((a) => takenCode(state.members[a.id]))) await readCloudMembers(c);
        if (cloudMembers === null && unlinked.length > 0) {
          deps.log(`cloud secret sync: not started this time: the members of the workspace could not be read, so it is not known which of them is ${unlinked.join(', ')} here`);
          return throttledThisPass ? 'throttled' : 'stopped';
        }
        if (!ctx.ready()) return 'stopped';
      }
      if (out !== 'done') return out;
      if (throttledThisPass) return 'throttled';
      out = await uploadRepositories(c, state, agents);
      if (out !== 'done') return out;
      if (throttledThisPass) return 'throttled';

      // A limit names local members (by their current name); each goes up as its linked cloud id.
      const memberIds = new Map<string, string>();
      for (const a of agents) { const id = linkOf(c, state, a); if (id) memberIds.set(a.friendlyName, id); }
      let gitNames: Set<string>;
      try { gitNames = gitCredentialSecretNames(agents); } catch {
        once('secrets:no-git-names', 'cloud upload: secrets stay local this pass: the git-backing secret list could not be read');
        return 'done';
      }
      const listed = deps.listLocalSecrets();
      // A private key stays local, and its name joins the git-backing set so a later value change keeps it local too.
      const keyNames = listed.candidates.filter((x) => !gitNames.has(x.name) && holdsPrivateKey(x.plaintext)).map((x) => x.name);
      if (keyNames.length > 0) {
        try { rememberGitSecretNames(keyNames); } catch { /* kept local this pass anyway; the next pass records it */ }
        for (const n of keyNames) { gitNames.add(n); once(`key:${n}`, `cloud upload: secret ${n} kept local: holds a private key`); }
      }
      const candidates = listed.candidates.filter((x) => !gitNames.has(x.name));
      for (const x of listed.candidates) if (gitNames.has(x.name) && !keyNames.includes(x.name)) once(`git:${x.name}`, `cloud upload: secret ${x.name} kept local: backs a git credential`);
      const skipped = listed.skipped;
      for (const s of skipped) once(`skip:${s.name}:${s.reason}`, `cloud upload: secret ${s.name} stays local: ${s.reason}`);
      // A pending record whose local secret is gone needs no more work.
      const names = new Set(candidates.map((x) => x.name));
      let pruned = false;
      for (const [name, p] of Object.entries(state.secrets.pending)) {
        if (names.has(name)) continue;
        // Keep the policy of an id that reached the cloud, so it never resolves looser.
        if (p.cloudId && !state.secrets.uploaded[p.cloudId]) {
          state.secrets.uploaded[p.cloudId] = { name, networkPolicy: p.networkPolicy, members: p.members, memberIds: p.memberIds ?? idsOfNames(p.members), ...(p.own === true ? { own: true } : {}) };
          ctx.store.rememberUploaded(p.cloudId, state.secrets.uploaded[p.cloudId]);
        }
        delete state.secrets.pending[name];
        pruned = true;
      }
      if (pruned && !save(state)) return 'stopped';
      for (const cand of candidates) {
        if (ctx.inUse && !ctx.inUse()) return notInUse();
        const r = await uploadSecret(c, ctx, state, cand, memberIds);
        if (r === 'locked' || r === 'stopped' || r === 'throttled') return r;
        // A 429 anywhere in this pass (a read-back, a refresh) ends it: the sync backs off.
        if (throttledThisPass || ctx.throttled?.()) { deps.log('cloud upload: the cloud answered 429; the rest waits for the backoff'); return 'throttled'; }
      }
      return heldBack ? 'locked' : 'done';
    } catch (err: any) {
      if (err instanceof JoinChangedError) { deps.log('cloud upload: this device was joined again during the pass, the sync was switched off, or hub-credentials.json could not be read; stopped, nothing more is sent and the remaining local secrets stay'); return 'stopped'; }
      if (err instanceof UploadStateUnreadableError) { once(`state:${err.message}`, `cloud upload stopped: ${err.message}`); return 'stopped'; }
      deps.log(`cloud upload: pass failed (${err?.code ?? err?.name ?? 'error'}); nothing more was deleted`);
      return 'stopped';
    }
  }

  return { run };
}

function stricter(a: CloudNetworkPolicy, b: CloudNetworkPolicy): CloudNetworkPolicy {
  const rank = { allow: 0, confirm: 1, deny: 2 } as const;
  return rank[b] > rank[a] ? b : a;
}
