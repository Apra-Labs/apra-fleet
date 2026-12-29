/**
 * Cloud device sync of workspace secrets (cloud -> device).
 *
 * Runs only when the device is joined to the cloud (apra-fleet join) AND
 * config.json sets cloud.deviceSync to true (maybeStartCloudSecretSync). A
 * device without both opens no socket, sends no request, and resolves
 * {{secret.NAME}} from its local store exactly as before.
 *
 * Cloud contract:
 *  - Change hints come from the change channels (cloud-change-channel.ts),
 *    chosen by cloud.changeChannel: the websocket ping/pong
 *    (cloud-change-channel-ws.ts) and the HTTP heartbeat reply
 *    (cloud-device.ts, handed in through heartbeatFeed). Each hint is a
 *    changeSeq for cloud-change-tracker.ts; nothing here knows the transport.
 *    The refusal state is kept here and shared with the channels (ChannelGate).
 *  - Which channels run is the cloud's offer in the authenticated heartbeat
 *    reply (applyAdvert, readChannelAdvert), narrowed by cloud.changeChannel:
 *    config can only remove an offered kind. The choice holds for one
 *    advertisement rev and credential; a new rev, a new credential or a
 *    restart chooses again. The websocket URL comes only from that reply,
 *    so no socket opens before the first good heartbeat, and none at all
 *    when the cloud offers no websocket. One socket at most.
 *  - GET {server}/v1/ws/{id}/device/secrets with If-None-Match -> 304, or 200
 *    {changeSeq, manifestVersion, secrets:[{id,name,kind,networkPolicy,deviceLinked,members,
 *    valueVersion,expiresAt,updatedAt,transient?}]}
 *    with an ETag; changeSeq also in the X-Change-Seq header (200 and 304).
 *    When it is pulled is cloud-change-tracker.ts: at start, on a changeSeq
 *    difference (after a random wait), every 25 to 35 minutes, with a 429
 *    backoff.
 *  - POST {server}/v1/ws/{id}/device/secrets/{sid}/value -> {kind, value,
 *    valueVersion, ...} for a static secret. 404 and 403 not_linked/expired
 *    drop the value.
 *  - A 401 that the cloud itself sent (its error code is in the reply) refuses
 *    the credential: the secrets are held back, and only when a second one
 *    follows, at least CONFIRM_REFUSAL_MS later and with no good answer in
 *    between, everything is deleted. A 403 "forbidden" and a 401 on the
 *    websocket only hold back or ask again. After the deletion nothing is asked
 *    until a heartbeat is accepted (heartbeatAccepted) or the computer joins
 *    again. Anything else (another 403 or 401,
 *    429, 5xx, a proxy page, no connection) is temporary.
 *
 * What is held is stored for the next start (cloud-secret-store.ts), and the
 * git sign-ins made from cloud secrets follow each list (cloud-secret-signins.ts).
 * Responses are never logged:
 * log lines carry a status code, a changeSeq, a secret's name and id (with
 * control characters replaced, logSafe) or nothing.
 *
 * After each successful pull the device -> cloud upload runs
 * (cloud-device-upload.ts): local members, repositories and persistent
 * secrets go up while the workspace is unlocked; a local secret is removed
 * only after its cloud copy was read back and matched. Something new here (a
 * secret, a member, a repository, also one that the command line made) starts
 * such a pull within about a minute, not while the workspace is locked.
 *
 * Not built yet (seams):
 *  - Values encrypted to a device key (X25519 keypair, private key in the OS
 *    keychain). fetchValue() is the one place a value arrives; decryption
 *    goes there.
 *  - pooled and live kinds are listed but not resolved (RESOLVABLE_KINDS).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { FLEET_DIR } from '../paths.js';
import type { DeviceCredentials } from './cloud-device.js';
import { readDeviceCredentials } from './cloud-device.js';
import {
  CloudSecretStore,
  cloudDeviceSyncEnabled,
  manifestPolicyUnknown,
  manifestScopeMalformed,
  setActiveCloudSecretStore,
  type CloudSecretEntry,
} from './cloud-secret-store.js';
import { isCloudSecretEntry } from './cloud-secret-file.js';
import { activeCloudSecretStore, cloudSecretsPath, setCloudSignInsListener } from './cloud-secret-gate.js';
import { createCloudSignIns, signInTimers, type CloudSignIns } from './cloud-secret-signins.js';
import { logSafe, readJsonCapped, readRefusal } from './cloud-http.js';
import { createDeviceUploader, type DeviceUploadContext, type UploadOutcome } from './cloud-device-upload.js';
import { captureCommandKeys } from './cloud-command-state.js';
import { cloudSidePolicy, credentialList, deleteLocalAfterCloudReceipt, localSecretsForCloudUpload } from './credential-store.js';
import { PING_INTERVAL_MS, createChangeTracker, readChangeSeq, resolvePingIntervalMs, type PullReason, type PullResult } from './cloud-change-tracker.js';
import { createHeartbeatChannel, readChannelAdvert, resolveChangeChannels, type ChangeChannel, type ChannelGate, type HintListener } from './cloud-change-channel.js';
import { createWsChannel, realOpenSocket, type SocketHandle, type SocketHandlers } from './cloud-change-channel-ws.js';
import { loadUserConfig, readDeviceSyncSwitch } from './user-config.js';
import { getAllAgents } from './registry.js';
import { setSecretStoredListener } from '../utils/secret-stored.js';
import type { CloudBeadsSync } from './cloud-beads-sync.js';
import type { CloudSprintSync } from './cloud-sprint-sync.js';
import type { CloudOrders } from './cloud-orders.js';
import type { MemberOrders } from './cloud-member-orders.js';
import { getStrategy } from './strategy.js';
import { cloudSyncEnded, sameJoin } from './cloud-joined.js';
import { localSecretValuesForRedaction } from './credential-store.js';
import { createTextsSwitch, type TextsSwitch } from './cloud-texts-switch.js';

export { readJsonCapped };
export {
  MAX_FRAME_BYTES,
  RECONNECT_BASE_MS,
  RECONNECT_MAX_MS,
  REFUSED_RECHECK_MS,
  STABLE_OPEN_MS,
  realOpenSocket,
  wsUrlRefusal,
  type SocketEnd,
  type SocketHandle,
  type SocketHandlers,
} from './cloud-change-channel-ws.js';
/** How often this computer is looked at for something new to upload. */
export const LOCAL_LOOK_MS = 60 * 1000;
/** Most per-secret change lines logged for one manifest; the rest are counted. */
export const MAX_CHANGE_LINES = 20;
/** Most secret names in the line for values that failed with a 403; the rest are counted. */
const MAX_403_NAMES = 5;

/** The log text for values that failed with a temporary 403: the count and the secrets' names. */
export function value403Text(names: string[]): string {
  const more = names.length - MAX_403_NAMES;
  return `${names.length} secret value${names.length === 1 ? '' : 's'} could not be fetched (HTTP 403): ${names.slice(0, MAX_403_NAMES).map(logSafe).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

interface CloudView { name: string; policy: 'allow' | 'confirm' | 'deny'; members: string }

function membersText(m: string[] | '*'): string {
  return m === '*' ? 'all' : m.length === 0 ? 'none' : m.map(logSafe).join(', ');
}

/** A manifest version for a log line: printable characters only, at most 64. */
function versionText(etag: string | null): string {
  if (!etag) return 'without a version';
  const v = etag.replace(/^W\//, '').replace(/^"|"$/g, '');
  return /^[\x21-\x7e]{1,64}$/.test(v) ? v : 'with an unreadable version';
}
/** Largest manifest or value reply read; a bigger one is refused unread. */
export const MAX_REPLY_BYTES = 1024 * 1024;
/** The error codes with which the cloud itself refuses a device credential (401). */
const CREDENTIAL_401 = new Set(['unauthorized', 'invalid_token', 'revoked']);
/** A second 401 counts from here on after the first. */
export const CONFIRM_REFUSAL_MS = 4 * 60 * 1000;
/** After a refusal the cloud is asked again this soon, then at growing intervals up to the second. */
export const REFUSAL_RECHECK_MS = 5 * 60 * 1000;
const REFUSAL_RECHECK_MAX_MS = 30 * 60 * 1000;
const MAX_ERROR_REPLY_BYTES = 16 * 1024;
/** After a failed write or removal of the file it is tried again this soon, then at growing intervals up to the second. */
export const STORE_RETRY_MS = 60 * 1000;
const STORE_RETRY_MAX_MS = 30 * 60 * 1000;
const MAX_EXPIRY_TIMER_MS = 6 * 60 * 60 * 1000;

/** Tells one credential from another without keeping it. */
const fingerprint = (credential: string): string => crypto.createHash('sha256').update(credential).digest('hex').slice(0, 16);
const REQUEST_TIMEOUT_MS = 30 * 1000;

export interface CloudSecretSyncDeps {
  /** The sprint texts switch (cloud-texts-switch.ts): the heartbeat's `sprintTexts` goes to it. */
  sprintTexts?: TextsSwitch;
  fetch: typeof fetch;
  openSocket(url: string, headers: Record<string, string>, handlers: SocketHandlers): SocketHandle;
  readCredentials(): DeviceCredentials | null;
  store: CloudSecretStore;
  log(msg: string): void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  /** 0..1, for backoff jitter and the change-detection waits (default Math.random). */
  random?(): number;
  /** Backoff base and cap (default RECONNECT_BASE_MS, RECONNECT_MAX_MS). */
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  /** Default STABLE_OPEN_MS. */
  stableOpenMs?: number;
  /** Default PING_INTERVAL_MS (tests only). */
  pingIntervalMs?: number;
  now?(): number;
  /** cloud.changeChannel from config.json: "ws", "heartbeat" or "both" (default). */
  changeChannel?: unknown;
  /** The change channels to use instead of the built-in ones (tests, other transports). */
  channels?: ChangeChannel[];
  /**
   * The device -> cloud upload (cloud-device-upload.ts), run after each
   * successful manifest pull. Absent: nothing is uploaded.
   */
  upload?(ctx: DeviceUploadContext): Promise<UploadOutcome>;
  /** One text for each thing here that the upload would look at; a new text starts a pull. Absent: only the cloud starts pulls. */
  localItems?(): string[];
  /**
   * The cloud beads sync (cloud-beads-sync.ts): gets every beadsSeq a channel
   * delivers and a detection with each start and periodic pull. Absent:
   * beadsSeq is ignored.
   */
  beads?: CloudBeadsSync;
  /**
   * The sprint orders (cloud-orders.ts): gets every ordersSeq a channel
   * delivers, changed or not. Absent: ordersSeq is ignored.
   */
  orders?: Pick<CloudOrders, 'marker' | 'stop' | 'heartbeat' | 'runsHint'>;
  /**
   * Told whether the cloud secret values are complete in this process: true
   * after a manifest pull that was applied (every listed value in memory or
   * definitively refused), false after a failed pull, a refusal or a
   * credential change. The beads sync redacts with these values and runs no
   * pass until they are complete.
   */
  onSecretsComplete?(complete: boolean): void;
  /** The upkeep of the git sign-ins made from cloud secrets. Absent: none (tests). */
  signIns?: CloudSignIns;
  /** True when this computer left the workspace for certain (the credential file is gone). */
  hasLeft?(): boolean;
  /** Told once when this computer left the workspace (after the secrets were deleted). */
  onLeft?(): void;
  /**
   * The server runs already (a join while sprints run): the store is used for
   * secrets only once it holds the whole list with every value and the members
   * are linked. Until then secrets resolve as before. Without it the store is
   * used at once, as at a server start.
   */
  live?: boolean;
  /** Whether config.json says now that the sync is on. While it does not, nothing is uploaded and a `live` start does not complete; secrets are still pulled. Absent: on. */
  switchedOn?(): boolean;
}

export interface CloudSecretSyncHandle {
  stop(): void;
  /** Pulls the manifest now (tests); resolves when the pull and its value fetches are done. */
  pull(): Promise<void>;
  /** Whether the store of this sync is the one secrets resolve with (`live`: not before the first complete pull). */
  inUse?(): boolean;
  /** Resolves when the pull made at start (and its upload pass) is done. */
  firstPull: Promise<void>;
  /** A changeSeq hint from any source, as a channel would deliver it (tests). */
  announce(changeSeq: unknown, source: string): void;
  /** Where the HTTP heartbeat hands its changeSeq; absent when the heartbeat channel is not selected. */
  heartbeatFeed?(changeSeq: unknown, beadsSeq?: unknown, ordersSeq?: unknown): void;
  /** Set by the server: told each time the cloud accepted this credential (a list pull, an open socket), so that a heartbeat it had refused is tried at once. */
  onAccepted?: (credential: string) => void;
  /** Told by the server at each heartbeat the cloud accepted: after the secrets were deleted for a refusal of this credential, the list is asked for again. */
  heartbeatAccepted(credential: string): void;
  /** What the sprint orders say in a heartbeat, and the `runs` of its answer. */
  orders?: Pick<CloudOrders, 'heartbeat' | 'runsHint'>;
  /**
   * The authenticated heartbeat reply's channel fields, raw (channels, wsUrl,
   * pingIntervalSec): which channels run, the socket URL and the ping period.
   */
  applyAdvert(reply: { channels?: unknown; wsUrl?: unknown; pingIntervalSec?: unknown } | null | undefined): void;
  /** The authenticated heartbeat reply's `sprintTexts`, raw (null: the reply has none, which is off). */
  sprintTexts?(raw: unknown): void;
}

/** Starts the sync. Never throws; see the module comment for the contract. */
export function startCloudSecretSync(deps: CloudSecretSyncDeps): CloudSecretSyncHandle {
  const store = deps.store;
  const handle = {} as CloudSecretSyncHandle;
  let inUse = !deps.live;
  if (inUse) setActiveCloudSecretStore(store);
  const random = deps.random ?? Math.random;

  let stopped = false;
  let refusedCredential: string | null = null;
  /** After the secrets were deleted for a refusal: a pull is wanted because a heartbeat was accepted, it runs, how many there were, and when the next one may be. */
  let retryWanted = false;
  let retrying = false;
  let retries = 0;
  let retryAt = 0;
  let etag: string | null = null;
  let failingLogged = false;
  /** Set at start and by each changeSeq-triggered or periodic pull; handed to the upload once. */
  let membersStale = true;
  const policyWarned = new Set<string>();
  const scopeWarned = new Set<string>();
  const dupWarned = new Set<string>();

  const creds = () => deps.readCredentials();
  const base = (c: DeviceCredentials) => `${c.server.replace(/\/+$/, '')}/v1/ws/${encodeURIComponent(c.workspaceId)}/device/secrets`;
  const auth = (c: DeviceCredentials) => ({ Authorization: `Bearer ${c.credential}`, Accept: 'application/json' });

  function failOnce(msg: string): void {
    if (!failingLogged) deps.log(`cloud secret sync: ${msg}; tried again at the next change hint or periodic pull`);
    failingLogged = true;
  }

  const nowMs = () => (deps.now ?? Date.now)();
  /** The credential the held manifest and values were pulled with. */
  let heldFor: string | null = null;
  let secretsComplete = false;
  /** The values were complete and the held manifest still has every one of them (a pull that failed changed nothing). */
  function heldStillComplete(): boolean {
    return secretsComplete && store.manifestKnown() && store.missingValues().length === 0;
  }
  function setComplete(v: boolean): void {
    const was = secretsComplete;
    secretsComplete = v;
    try { deps.onSecretsComplete?.(v); } catch { /* never blocks the sync */ }
    // Values just became complete: a beads pass that waited for them runs now.
    if (v && !was) deps.beads?.detect();
  }

  /**
   * A new credential: the handled changeSeq and the etag are the old one's.
   * Of another device or workspace, the secrets are too: they are deleted
   * before the pull with the new one, and the git sign-ins made from them are
   * removed. For the same device (joined again) they stay.
   */
  function forgetIfCredentialChanged(c: DeviceCredentials): void {
    const other = store.bindJoin(c);
    if (heldFor !== null && heldFor !== c.credential) {
      deps.log(other
        ? 'cloud secret sync: this computer was joined as another device or to another workspace; the cloud secrets of the old one were deleted'
        : 'cloud secret sync: the device credential changed; the cloud secrets are pulled again');
      tracker.reset();
      etag = null;
      setComplete(false);
    }
    if (other) signInsNow();
    const held = store.suspension();
    if (held && held.credential !== fingerprint(c.credential)) store.resume();
    heldFor = c.credential;
  }

  function signInsNow(): void {
    try { deps.signIns?.reconcile(); } catch { /* looked at again after the next pull */ }
  }

  let recheckTimer: unknown = null;
  let rechecks = 0;
  function armRecheck(): void {
    if (stopped || recheckTimer !== null) return;
    const ms = Math.min(REFUSAL_RECHECK_MAX_MS, REFUSAL_RECHECK_MS * 2 ** Math.min(rechecks, 5));
    rechecks++;
    recheckTimer = deps.setTimeout(() => { recheckTimer = null; void tracker.pullNow('recheck'); }, ms);
  }

  function credentialAccepted(credential: string): void {
    try { handle.onAccepted?.(credential); } catch { /* never fails a pull or a channel */ }
  }

  /** The cloud accepted the credential: a refusal before was a hiccup. */
  function accepted(c: DeviceCredentials): void {
    credentialAccepted(c.credential);
    rechecks = 0;
    if (recheckTimer !== null) { deps.clearTimeout(recheckTimer); recheckTimer = null; }
    if (!store.suspension()) return;
    store.resume();
    deps.log('cloud secret sync: the cloud accepts the device credential again; the cloud secrets can be used again');
  }

  /**
   * The cloud refused the credential. `counts`: its own 401. The secrets are
   * held back at once; they are deleted only at a second 401 that counts, some
   * minutes after the first.
   */
  function refused(c: DeviceCredentials, status: number, counts: boolean): void {
    // A late answer: the sync stopped, or the computer joined again meanwhile.
    if (stopped || creds()?.credential !== c.credential) return;
    // Still refused although a heartbeat was accepted: all is as it was, and nothing new is said.
    if (retrying) {
      retrying = false;
      etag = null;
      if (listArrived) store.wipe();
      return;
    }
    const held = store.suspension();
    const t = nowMs();
    const first = held?.at401;
    if (counts && first !== undefined && t - first >= CONFIRM_REFUSAL_MS) { refusedForGood(c, status); return; }
    // A clock that was set back starts the wait again.
    const at401 = counts ? (first !== undefined && first <= t ? first : t) : first;
    store.suspend({ credential: fingerprint(c.credential), ...(at401 !== undefined ? { at401 } : {}) });
    setComplete(false);
    if (!held) deps.log(`cloud secret sync: the device credential was refused (${status}); the cloud secrets are held back and the cloud is asked again in ${REFUSAL_RECHECK_MS / 60000} minutes; nothing is deleted yet`);
    armRecheck();
    for (const ch of channels) ch.refresh?.();
  }

  function refusedForGood(c: DeviceCredentials, status: number): void {
    refusedCredential = c.credential;
    retries = 0;
    retryAt = 0;
    etag = null;
    tracker.reset();
    store.wipe();
    setComplete(false);
    deps.log(`cloud secret sync stopped: the device credential was refused again (${status}); the cloud secrets on this computer are deleted and the git sign-ins made from them are removed. They come back when the cloud accepts this computer again; if it was revoked or deleted, join again with a new key (apra-fleet join)`);
    try { deps.signIns?.endAll('refused'); } catch { /* the records are looked at again at the next start */ }
    // Nothing more is recorded; the word of an accepted heartbeat turns it on again.
    try { deps.sprintTexts?.learn(false); } catch { /* the next word */ }
    for (const ch of channels) ch.refresh?.();
  }

  /**
   * A heartbeat with this credential was accepted. When the secrets were deleted
   * for a refusal of it, one pull finds out whether it holds for them too; while
   * those pulls are refused, the next one waits at growing intervals.
   */
  function heartbeatAccepted(credential: string): void {
    if (stopped || credential !== refusedCredential) return;
    const wait = retryAt - nowMs();
    // More than the longest wait: the clock was set back.
    if (wait > 0 && wait <= REFUSAL_RECHECK_MAX_MS) return;
    retryWanted = true;
    void tracker.pullNow('recheck');
  }

  /** The cloud answered the pull after an accepted heartbeat with its list: the refusal is over. */
  function refusalOver(): void {
    refusedCredential = null;
    deps.log('cloud secret sync: the cloud accepts this computer again; its cloud secrets are pulled again. Git sign-ins that were removed stay removed until they are set up again (provision_vcs_auth)');
  }

  /** Whether a 401 is the cloud's own answer about the credential, not one of something in between. */
  async function isCloud401(res: Response): Promise<boolean> {
    const body = await readJsonCapped(res, MAX_ERROR_REPLY_BYTES) as { error?: { code?: unknown } | null } | null;
    const code = body?.error?.code;
    return typeof code === 'string' && CREDENTIAL_401.has(code);
  }

  let storeTimer: unknown = null;
  let storeTries = 0;
  /** What could not be stored or deleted is tried again after a minute, then at growing intervals. */
  function armStore(): void {
    if (stopped || storeTimer !== null) return;
    if (!store.storePending()) { storeTries = 0; return; }
    const ms = Math.min(STORE_RETRY_MAX_MS, STORE_RETRY_MS * 2 ** Math.min(storeTries, 10));
    storeTries++;
    storeTimer = deps.setTimeout(() => { storeTimer = null; store.flush(); armStore(); }, ms);
  }

  let expiryTimer: unknown = null;
  /** Deletes expired values, and comes back when the next one expires. */
  function expire(): void {
    if (expiryTimer !== null) { deps.clearTimeout(expiryTimer); expiryTimer = null; }
    if (stopped) return;
    store.dropExpired();
    armStore();
    const next = store.nextExpiry();
    if (next !== null) expiryTimer = deps.setTimeout(() => { expiryTimer = null; expire(); }, Math.min(MAX_EXPIRY_TIMER_MS, Math.max(0, next - nowMs())));
  }

  function announce(v: unknown, source: string): void {
    if (stopped) return;
    const seq = readChangeSeq(v);
    if (seq === null) return;
    // An announcement read with a new credential (the heartbeat re-reads the
    // file): its marker belongs to another device, so pull now whatever it says.
    const c = creds();
    if (c && heldFor !== null && c.credential !== heldFor && c.credential !== refusedCredential) { void tracker.pullNow('credential'); return; }
    tracker.announce(seq, source);
  }

  /** ok: the value is in memory, or definitively refused (dropped). retry: try again at the next pull. http-403: the same, logged by the caller. */
  async function fetchValue(c: DeviceCredentials, entry: CloudSecretEntry): Promise<'ok' | 'retry' | 'http-403' | 'throttled' | 'refused'> {
    const name = logSafe(entry.name);
    let res: Response;
    try {
      res = await deps.fetch(`${base(c)}/${encodeURIComponent(entry.id)}/value`, {
        method: 'POST',
        headers: auth(c),
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      deps.log(`cloud secret ${name}: value fetch failed (network); retried at the next pull`);
      return 'retry';
    }
    if (res.status === 401) {
      if (await isCloud401(res)) { refused(c, 401, true); return 'refused'; }
      deps.log(`cloud secret ${name}: value fetch failed (HTTP 401, not from the cloud); retried at the next pull`);
      return 'retry';
    }
    if (res.status === 403 || res.status === 404) {
      const why = await readRefusal(res);
      if (why.credentialRefused) { refused(c, res.status, false); return 'refused'; }
      // 403 not_linked/expired and 404 are about this secret; any other 403 is temporary.
      if (res.status === 403 && why.code !== 'not_linked' && why.code !== 'expired') return 'http-403';
      store.dropValue(entry.id);
      deps.log(`cloud secret ${name}: value refused (${why.code ? logSafe(why.code) : `HTTP ${res.status}`})`);
      return 'ok';
    }
    if (res.status === 429) {
      await res.body?.cancel().catch(() => {});
      return 'throttled';
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      deps.log(`cloud secret ${name}: value fetch failed (HTTP ${res.status}); retried at the next pull`);
      return 'retry';
    }
    const body = await readJsonCapped(res, MAX_REPLY_BYTES) as { kind?: unknown; value?: unknown; valueVersion?: unknown } | null;
    if (!body || body.kind !== 'static' || typeof body.value !== 'string') {
      // Definitive: asking again gets the same reply, so the pull counts as
      // applied and the value is tried again only at the next pull (a changeSeq
      // move or the periodic pull), not at every heartbeat.
      store.dropValue(entry.id);
      deps.log(`cloud secret ${name}: the value reply was not a static value (or was too large); skipped until the next pull`);
      return 'ok';
    }
    store.setValue(entry.id, typeof body.valueVersion === 'number' ? body.valueVersion : entry.valueVersion, body.value);
    return 'ok';
  }

  /** What the cloud side gives each listed secret now: policy and member scope (local limits not included). */
  function cloudView(): Map<string, CloudView> {
    const out = new Map<string, CloudView>();
    for (const e of store.manifestEntries()) {
      const side = cloudSidePolicy(store, e);
      out.set(e.id, { name: e.name, policy: side.policy, members: membersText(side.members) });
    }
    return out;
  }

  /** One line per added, removed or changed secret (names, ids and policies only), capped. */
  function logChanges(before: Map<string, CloudView>, after: Map<string, CloudView>): void {
    const lines: string[] = [];
    for (const [id, a] of after) {
      const b = before.get(id);
      if (!b) { lines.push(`cloud secret ${logSafe(a.name)} (${logSafe(id)}) added: policy ${a.policy}, members ${a.members}`); continue; }
      const parts: string[] = [];
      if (b.policy !== a.policy) parts.push(`policy changed from ${b.policy} to ${a.policy}`);
      if (b.members !== a.members) parts.push(`members changed from ${b.members} to ${a.members}`);
      if (parts.length) lines.push(`cloud secret ${logSafe(a.name)} (${logSafe(id)}): ${parts.join(', ')}`);
    }
    for (const [id, b] of before) if (!after.has(id)) lines.push(`cloud secret ${logSafe(b.name)} (${logSafe(id)}) removed`);
    for (const l of lines.slice(0, MAX_CHANGE_LINES)) deps.log(l);
    if (lines.length > MAX_CHANGE_LINES) deps.log(`cloud secret sync: ${lines.length - MAX_CHANGE_LINES} more secret changes not listed`);
  }

  /**
   * Manifest pull plus value fetches. applied (with the manifest's changeSeq)
   * when the manifest is current (200 or 304) and every value it needed is
   * in memory or definitively refused.
   */
  async function pullManifest(c: DeviceCredentials, report = false): Promise<PullResult> {
    let res: Response;
    try {
      res = await deps.fetch(base(c), {
        headers: { ...auth(c), ...(etag ? { 'If-None-Match': etag } : {}) },
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      failOnce('manifest pull failed (network)');
      return { kind: 'failed' };
    }
    const headerSeq = readChangeSeq(res.headers?.get?.('x-change-seq') ?? undefined);
    let seq: number | null = headerSeq;
    let toFetch: CloudSecretEntry[];
    if (res.status === 304) {
      if (report) deps.log('cloud secret sync: manifest unchanged (304)');
      accepted(c);
      toFetch = store.missingValues();
    } else if (res.status === 401) {
      if (await isCloud401(res)) refused(c, 401, true);
      else failOnce('manifest pull failed (HTTP 401, not from the cloud)');
      return { kind: 'failed' };
    } else if (res.status === 403) {
      if ((await readRefusal(res)).credentialRefused) refused(c, res.status, false);
      else failOnce(`manifest pull failed (HTTP ${res.status})`);
      return { kind: 'failed' };
    } else if (res.status === 429) {
      await res.body?.cancel().catch(() => {});
      return { kind: 'throttled' };
    } else if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      failOnce(`manifest pull failed (HTTP ${res.status})`);
      return { kind: 'failed' };
    } else {
      const body = await readJsonCapped(res, MAX_REPLY_BYTES) as { changeSeq?: unknown; manifestVersion?: unknown; secrets?: unknown } | null;
      if (!body || !Array.isArray(body.secrets)) { failOnce('manifest reply was not understood'); return { kind: 'failed' }; }
      seq = readChangeSeq(body.changeSeq) ?? headerSeq;
      const entries = body.secrets.filter(isCloudSecretEntry);
      for (const e of entries) {
        // Logged once per secret; the unknown value itself is not printed.
        if (manifestPolicyUnknown(e) && !policyWarned.has(e.id)) {
          policyWarned.add(e.id);
          deps.log(`cloud secret ${logSafe(e.name)}: the cloud sent ${e.networkPolicy === undefined ? 'no network policy' : 'a network policy this device does not know'}; treated as deny`);
        }
        if (manifestScopeMalformed(e) && !scopeWarned.has(e.id)) {
          scopeWarned.add(e.id);
          deps.log(`cloud secret ${logSafe(e.name)}: the cloud sent ${e.deviceLinked === undefined && e.members === undefined ? 'no member scope' : 'a member scope this device cannot read'}; no member may use it`);
        }
      }
      accepted(c);
      const before = cloudView();
      // Ids of entries that were not understood count as listed: they are not withdrawn.
      const ids = body.secrets.map((e) => (e as { id?: unknown } | null)?.id).filter((id): id is string => typeof id === 'string');
      toFetch = store.applyManifest(entries, ids);
      const tag = res.headers?.get?.('etag');
      const newEtag = tag ?? (typeof body.manifestVersion === 'string' ? `"${body.manifestVersion}"` : null);
      if (newEtag !== etag) deps.log(`cloud secret sync: new manifest ${versionText(newEtag)} (${entries.length} secrets)`);
      etag = newEtag;
      logChanges(before, cloudView());
      // Two secrets of one name: refused (neither resolves) and reported, once per name and pair of ids.
      for (const name of store.duplicateNames()) {
        const ids = entries.filter((e) => e.name === name).map((e) => e.id).sort().join(',');
        const key = `${name}\n${ids}`;
        if (dupWarned.has(key)) continue;
        dupWarned.add(key);
        deps.log(`cloud secret ${logSafe(name)}: the manifest lists more than one secret of that name for this device (cloud ids ${logSafe(ids)}); the name is refused and resolves to none of them until only one is left`);
      }
    }
    listArrived = true;
    let complete = true;
    const forbidden: string[] = [];
    try { for (const entry of toFetch) {
      if (stopped || (c.credential === refusedCredential && !retrying) || !sameJoin(creds(), c)) return { kind: 'failed' };
      const r = await fetchValue(c, entry);
      if (r === 'refused') return { kind: 'failed' };
      // A 429 ends the pass: the next pull waits for the backoff (rule 7).
      if (r === 'throttled') return { kind: 'throttled' };
      if (r === 'http-403') forbidden.push(entry.name);
      if (r === 'retry' || r === 'http-403') complete = false;
    } } finally { store.flush(); }
    if (forbidden.length > 0) failOnce(value403Text(forbidden));
    // A value still missing leaves the old changeSeq, so the next announcement pulls again.
    if (!complete) return { kind: 'failed' };
    // A pull that worked ends the failing run, so the next failure is logged again.
    failingLogged = false;
    return { kind: 'applied', seq };
  }

  /** The cloud answered this pull with its list (or that it did not change). */
  let listArrived = false;
  let stateErrorLogged: string | null = null;

  /** After a list: what was made from the secrets follows it. */
  function followUp(): void {
    expire();
    signInsNow();
    for (const ch of store.takeCopyChanges()) {
      const where = ch.note.use === 'github-app-key' ? 'the GitHub App key of this server (set it up again with setup_git_app)'
        : ch.note.use === 'ssh-password' ? `the SSH password of member ${logSafe(ch.member)} (update_member with the password)`
        : ch.note.use === 'llm-auth' ? `the AI sign-in of member ${logSafe(ch.member)} (provision_llm_auth)`
        : `the KB token on member ${logSafe(ch.member)} (provision_kb_auth)`;
      deps.log(`cloud secret ${logSafe(ch.note.name)} ${ch.gone ? 'was withdrawn' : 'has a new value'}, but a copy of the old value is still used as ${where}; that copy is not changed by itself`);
    }
  }

  /** The computer left the workspace while the server runs. */
  function leftWorkspace(): void {
    deps.log('cloud secret sync: this computer left the cloud workspace; its cloud secrets are deleted and the git sign-ins made from them are removed');
    heldFor = null;
    etag = null;
    tracker.reset();
    store.wipe();
    setComplete(false);
    try { deps.signIns?.endAll('left'); } catch { /* the records are looked at again at the next start */ }
    // Nothing more is recorded for a workspace this computer left.
    try { deps.sprintTexts?.learn(false); } catch { /* the server start removes it */ }
    try { deps.onLeft?.(); } catch { /* removed at the next start */ }
  }

  async function pullOnce(reason: PullReason): Promise<PullResult> {
    if (stopped) return { kind: 'failed' };
    // A channel bound to a credential (the socket) reconnects when it changed.
    for (const ch of channels) ch.refresh?.();
    const c = creds();
    if (!c && heldFor !== null && deps.hasLeft?.()) leftWorkspace();
    // What could not be stored or deleted last time.
    store.flush();
    if (!c) return { kind: 'failed' };
    if (c.credential === refusedCredential) {
      if (!retryWanted) return { kind: 'failed' };
      retrying = true;
      retryAt = nowMs() + Math.min(REFUSAL_RECHECK_MAX_MS, REFUSAL_RECHECK_MS * 2 ** Math.min(retries, 5));
      retries++;
    }
    retryWanted = false;
    forgetIfCredentialChanged(c);
    listArrived = false;
    // Anything a changeSeq or the periodic pull reports may include a member change.
    if (reason === 'change' || reason === 'follow-up' || reason === 'periodic' || reason === 'credential') membersStale = true;
    // An unreadable upload state file blocks cloud values (fail closed); it is
    // read again here, so fixing it needs no restart.
    const stateError = store.retryUploadState();
    if (stateError) {
      if (stateErrorLogged !== stateError.message) deps.log(`cloud secret sync: ${stateError.message}`);
      stateErrorLogged = stateError.message;
    } else if (stateErrorLogged !== null) {
      stateErrorLogged = null;
      deps.log('cloud secret sync: the upload state file reads again; cloud secrets resolve');
    }
    let result: PullResult;
    try { result = await pullManifest(c, true); } catch { retrying = false; failOnce('manifest pull failed'); setComplete(heldStillComplete()); return { kind: 'failed' }; }
    // Not over at a refusal (refused() ended the try) nor without an answer.
    if (retrying && listArrived && !stopped && sameJoin(creds(), c)) refusalOver();
    retrying = false;
    // The beads detection rides on the start and periodic pulls (no poller of
    // its own), and only once the secret values it strips are complete.
    const wasComplete = secretsComplete;
    // An applied pull makes the values complete. Any other pull (network, 429,
    // a value that could not be fetched) never makes them complete; it keeps
    // them complete only while the held manifest still has every value.
    setComplete(inUse && (result.kind === 'applied' || heldStillComplete()));
    if (result.kind === 'applied' && wasComplete && (reason === 'start' || reason === 'periodic')) deps.beads?.detect();
    // The upload runs inside the serialized pull, so it always sees a fresh
    // manifest, and only when the cloud answered: a lock or a failure ends
    // the pass and the next pull tries again.
    if (store.suspension()) armRecheck();
    if (result.kind !== 'applied' || !deps.upload || stopped || !sameJoin(creds(), c)) {
      if (listArrived && !stopped && sameJoin(creds(), c)) followUp();
      return result;
    }
    if (!switchedOn()) {
      if (!offLogged) deps.log(inUse ? 'cloud secret sync: it was switched off (or config.json cannot be read), so nothing more is uploaded; the cloud secrets stay in use until the server restarts' : 'cloud secret sync: not started: it was switched off, or config.json cannot be read');
      offLogged = true;
      followUp();
      return result;
    }
    offLogged = false;
    const unreadFile = inUse ? null : store.unreadFile();
    if (unreadFile) { deps.log(`cloud secret sync: not started this time: ${unreadFile} could not be read`); return result; }
    const stale = membersStale;
    membersStale = false;
    // Not readable now: the next look finds all of it new and pulls again.
    seen = localItems() ?? new Set();
    let outcome: UploadOutcome = 'done';
    let refreshThrottled = false;
    const joined = () => sameJoin(creds(), c);
    const isCurrent = () => joined() && switchedOn();
    const ready = (): boolean => {
      const unread = store.unreadFile();
      const why = stopped ? 'the server stops'
        : !joined() ? 'this computer was joined again, or hub-credentials.json could not be read'
        : !switchedOn() ? 'it was switched off, or config.json could not be read'
        : unread ? `${unread} could not be read` : null;
      if (why) { deps.log(`cloud secret sync: not started this time: ${why}`); return false; }
      inUse = true;
      setActiveCloudSecretStore(store);
      setComplete(true);
      return true;
    };
    try {
      outcome = await deps.upload({
        creds: c,
        isCurrent,
        store,
        refreshManifest: async () => {
          if (stopped || !joined()) return;
          if ((await pullManifest(c)).kind === 'throttled') refreshThrottled = true;
        },
        membersStale: stale,
        ...(inUse ? {} : { ready }),
        inUse: () => !stopped && activeCloudSecretStore() === store,
        throttled: () => refreshThrottled,
      });
    } catch { /* the uploader never throws; a throw ends its pass only */ }
    waitsForUnlock = outcome === 'locked';
    // After the upload: it learns which workspace member is which member here.
    if (!stopped && joined()) followUp();
    return outcome === 'throttled' || refreshThrottled ? { ...result, throttled: true } : result;
  }

  /** What the last upload pass found here; null before the first one, or unreadable. */
  let seen: Set<string> | null = null;
  /** The unlock moves changeSeq, and that pull sends what waits. */
  let waitsForUnlock = false;
  let offLogged = false;
  /** The switch was found off since the last look that was allowed to pull: something may wait that `seen` names already. */
  let sawOff = false;
  const switchedOn = (): boolean => {
    const on = deps.switchedOn?.() ?? true;
    if (!on) sawOff = true;
    return on;
  };
  function localItems(): Set<string> | null {
    try { return deps.localItems ? new Set(deps.localItems()) : null; } catch { return null; }
  }
  function lookForNew(): void {
    if (stopped || !tracker.idle() || !switchedOn() || store.suspension() || !creds() || creds()?.credential === refusedCredential) return;
    if (sawOff) {
      // Switched on again: one pull for all that waited, whatever was seen or locked before, and the backlog with it.
      sawOff = false;
      deps.beads?.detect();
      void tracker.pullNow('local');
      return;
    }
    if (!seen || waitsForUnlock) return;
    const now = localItems();
    if (!now || [...now].every((i) => seen!.has(i))) return;
    // One try for each new thing: when it fails, the next regular pull sends it.
    seen = now;
    void tracker.pullNow('local');
  }
  const lookTimer = deps.localItems ? deps.setInterval(lookForNew, LOCAL_LOOK_MS) : null;

  const tracker = createChangeTracker({
    pull: async (reason) => {
      const result = await pullOnce(reason).finally(armStore);
      // Joined again during the pull: pull with the new credential right after, whether or not a hint says so.
      const c = creds();
      if (!stopped && c && heldFor !== null && c.credential !== heldFor && c.credential !== refusedCredential) void tracker.pullNow('credential');
      return result;
    },
    log: deps.log,
    setTimeout: deps.setTimeout,
    clearTimeout: deps.clearTimeout,
    random,
  });

  // The change channels: hints in, nothing else. The refusal state stays here.
  const gate: ChannelGate = {
    creds,
    // While the secrets are held back too: no socket is opened with that credential.
    isRefused: (credential) => credential === refusedCredential || store.suspension()?.credential === fingerprint(credential),
    // A socket answers with a status only: the pull finds out what the cloud says.
    refuse: (_c, status) => {
      deps.log(`cloud secret sync: the websocket was refused (${status}); the cloud is asked over HTTP`);
      void tracker.pullNow('recheck');
    },
    credentialChanged: () => { void tracker.pullNow('credential'); },
    accepted: credentialAccepted,
  };
  let heartbeatFeed: HintListener | undefined;
  let channels: ChangeChannel[];
  if (deps.channels) {
    channels = deps.channels;
  } else {
    const names = resolveChangeChannels(deps.changeChannel, deps.log);
    channels = [];
    if (names.includes('ws')) channels.push(createWsChannel({ ...deps, gate }));
    if (names.includes('heartbeat')) {
      const hb = createHeartbeatChannel(deps.now);
      channels.push(hb.channel);
      heartbeatFeed = hb.feed;
    }
  }
  // beadsSeq and ordersSeq are separate markers: each goes to its own part
  // only and never moves the manifest pull.
  for (const ch of channels) {
    ch.onPace?.((raw) => { if (!stopped && deps.pingIntervalMs === undefined) setPingInterval(raw); });
    ch.onHint((seq, beadsSeq, ordersSeq) => {
      if (ordersSeq !== undefined && !stopped) { try { deps.orders?.marker(ordersSeq, seq); } catch { /* never blocks the hint */ } }
      if (beadsSeq !== undefined && !stopped) { try { deps.beads?.hint(beadsSeq); } catch { /* never blocks the hint */ } }
      announce(seq, ch.name);
    });
  }

  let pingIntervalMs = deps.pingIntervalMs ?? PING_INTERVAL_MS;
  function setPingInterval(raw: unknown): void {
    const ms = resolvePingIntervalMs(raw);
    if (ms === pingIntervalMs) return;
    pingIntervalMs = ms;
    let used = false;
    for (const ch of channels) if (ch.setPingIntervalMs?.(ms)) used = true;
    // Only when a channel pings with it (not on the heartbeat alone).
    if (used) deps.log(`cloud secret sync: ping interval is now ${ms / 1000}s`);
  }

  /** The advertisement the current choice was made for: its rev (or source) and the credential. */
  let chosenFor: string | null = null;
  let offerLogged: string | null = null;
  function applyAdvert(reply: { channels?: unknown; wsUrl?: unknown; pingIntervalSec?: unknown } | null | undefined): void {
    if (stopped) return;
    const advert = readChannelAdvert(reply);
    // A channels object sticks per rev; the top-level fields have no rev, so they follow the offer itself.
    const what = advert.source === 'channels' ? `rev ${advert.rev}` : JSON.stringify(advert.hint);
    const key = `${advert.source}:${what}:${creds()?.credential ?? ''}`;
    if (key !== chosenFor) {
      // Rule: one choice per rev (and credential); a new one, or a restart, chooses again.
      chosenFor = key;
      let running = 0;
      let wsAllowed = false;
      let wsOffered = false;
      for (const ch of channels) {
        if (!ch.configure) { running++; continue; }
        const offer = advert.hint.find((e) => e.kind === ch.kind) ?? null;
        if (ch.kind === 'ws') { wsAllowed = true; wsOffered = offer !== null; }
        try { ch.configure(offer); } catch { /* a channel never blocks the others */ }
        if (offer) running++;
      }
      const state = running === 0 ? 'none' : wsAllowed && !wsOffered ? 'heartbeat-only' : 'ok';
      if (state !== offerLogged) {
        if (state === 'none') deps.log('cloud secret sync: the cloud offers no change channel that cloud.changeChannel allows; changes are picked up by the periodic pull only');
        if (state === 'heartbeat-only') deps.log('cloud secret sync: the cloud offers no websocket; change hints come from the heartbeat only');
      }
      offerLogged = state;
    }
    // A fixed period from the deps (tests) is kept.
    if (deps.pingIntervalMs === undefined) setPingInterval(advert.pingIntervalSec);
  }

  function stop(): void {
    stopped = true;
    tracker.stop();
    if (lookTimer !== null) deps.clearInterval(lookTimer);
    for (const t of [recheckTimer, expiryTimer, storeTimer]) if (t !== null) deps.clearTimeout(t);
    setCloudSignInsListener(null);
    store.onLocalChange = null;
    try { deps.signIns?.stop(); } catch { /* never blocks the stop */ }
    try { deps.sprintTexts?.stop(); } catch { /* never blocks the stop */ }
    try { deps.beads?.stop(); } catch { /* never blocks the stop */ }
    try { deps.orders?.stop(); } catch { /* never blocks the stop */ }
    for (const ch of channels) { try { ch.stop(); } catch { /* a channel never blocks the stop */ } }
    store.clear();
    setActiveCloudSecretStore(null);
  }

  let firstPull: Promise<void>;
  try {
    setCloudSignInsListener(signInsNow);
    store.onLocalChange = signInsNow;
    // What the stored secrets already tell without the cloud: expired, deleted here, another join.
    expire();
    signInsNow();
    firstPull = tracker.start();
    for (const ch of channels) ch.start();
  } catch (err) {
    // Half started: a pull that goes on alone would move local secrets away.
    stop();
    throw err;
  }
  return Object.assign(handle, { stop, inUse: () => inUse && !stopped, pull: () => tracker.pullNow('manual'), announce, firstPull, applyAdvert, heartbeatAccepted, ...(heartbeatFeed ? { heartbeatFeed } : {}), ...(deps.orders ? { orders: deps.orders } : {}), ...(deps.sprintTexts ? { sprintTexts: (raw: unknown) => deps.sprintTexts!.fromHeartbeat(raw) } : {}) });
}

export interface MaybeStartDeps {
  enabled(): boolean;
  start(): CloudSecretSyncHandle;
  log(msg: string): void;
}

/**
 * The guard: starts the sync only when cloud device sync applies to this
 * device (joined AND cloud.deviceSync on). Returns null otherwise, having
 * opened nothing and sent nothing.
 */
export function maybeStartCloudSecretSync(deps: MaybeStartDeps): CloudSecretSyncHandle | null {
  if (!deps.enabled()) return null;
  try {
    return deps.start();
  } catch (err: any) {
    deps.log(`cloud secret sync did not start: ${err?.message ?? String(err)}`);
    return null;
  }
}

/**
 * The beads sync, loaded lazily: it is optional, so a module of it that fails
 * to load must not stop the secret sync (which would refuse every secret). A
 * failure costs the backlog snapshots only and is logged once. Hints and
 * detections that arrive while it loads are handed over after.
 */
export function lazyBeadsSync(load: () => Promise<CloudBeadsSync>, log: (msg: string) => void): CloudBeadsSync {
  let real: CloudBeadsSync | null = null;
  let stopped = false;
  let detectWaiting = false;
  const hintsWaiting: unknown[] = [];
  const loaded = (async () => {
    try {
      const sync = await load();
      if (stopped) { sync.stop(); return; }
      real = sync;
      for (const seq of hintsWaiting.slice(-1)) real.hint(seq);
      if (detectWaiting) real.detect();
    } catch (err: any) {
      log(`cloud beads: the backlog snapshots could not load (${err?.message ?? String(err)}); none is uploaded until the server restarts with them working. Secrets are not affected.`);
    }
  })();
  return {
    hint(seq) { if (real) real.hint(seq); else hintsWaiting.push(seq); },
    detect() { if (real) real.detect(); else detectWaiting = true; },
    exportFile: async () => { await real?.exportFile(); },
    stop() { stopped = true; real?.stop(); },
    async idle() { await loaded; await real?.idle(); },
  };
}

/**
 * The backlog snapshots with the sprint views beside them. The views are
 * optional: when their module does not load or throws, one line is logged and
 * the snapshots go on.
 */
export async function withSprintViews(
  views: (refreshProjects: () => void) => Promise<CloudSprintSync>,
  beads: (onProjects: CloudSprintSync['projects']) => CloudBeadsSync,
  log: (msg: string) => void,
): Promise<CloudBeadsSync> {
  let sprints: CloudSprintSync | null = null;
  let sync: CloudBeadsSync | null = null;
  try { sprints = await views(() => sync?.detect()); } catch (err: any) {
    log(`cloud sprints: the sprint views could not load (${err?.message ?? String(err)}); no sprint is shown in the cloud until the server restarts with them working. Secrets and backlog snapshots are not affected.`);
  }
  const real = sync = beads((list, seq) => sprints?.projects(list, seq));
  return {
    hint: (seq) => real.hint(seq),
    detect: () => real.detect(),
    exportFile: () => real.exportFile(),
    stop: () => { try { sprints?.stop(); } catch { /* the snapshots stop either way */ } real.stop(); },
    idle: () => real.idle(),
  };
}

/**
 * The backlog snapshots with the cloud outbox beside them (cloud-outbox.ts):
 * a new backlog export file there starts a pass for the projects it serves;
 * each periodic detection also looks at the outbox, in case the watch missed
 * a file.
 */
export function withOutbox(sync: CloudBeadsSync, watcher: (handlers: { backlog: () => Promise<void> }) => { check(): Promise<void>; stop(): void; idle(): Promise<void> }, ensureOn: () => void = () => {}): CloudBeadsSync {
  const w = watcher({ backlog: () => sync.exportFile() });
  // A join after a leave, while the server ran: the switch comes back.
  const on = () => { try { ensureOn(); } catch { /* the next hint or pass tries again */ } };
  return {
    hint: (seq) => { on(); sync.hint(seq); },
    detect: () => { on(); sync.detect(); void w.check(); },
    exportFile: () => sync.exportFile(),
    stop: () => { try { w.stop(); } catch { /* the snapshots stop either way */ } sync.stop(); },
    idle: async () => { await w.idle(); await sync.idle(); },
  };
}

/**
 * The sprint orders, loaded at the first ordersSeq the cloud sends (an older
 * cloud sends none). A module that does not load costs the orders only, one
 * log line, and is not tried again until a restart. `atOnce`: load them without
 * waiting for that, because a sprint of an order may be running.
 */
export function lazyOrders(load: () => Promise<CloudOrders>, log: (msg: string) => void, atOnce = false): CloudOrders {
  let real: CloudOrders | null = null;
  let stopped = false;
  let loading: Promise<void> | null = null;
  let waiting: [unknown, unknown] | null = null;
  let tell: (() => void) | null = null;
  const begin = (): void => {
    loading ??= (async () => {
      try {
        const orders = await load();
        if (stopped) { orders.stop(); return; }
        real = orders;
        if (tell) real.subscribe?.(tell);
        if (waiting) real.marker(...waiting);
      } catch (err: any) {
        log(`cloud orders: sprint orders could not load (${logSafe(err?.message ?? err)}); none is taken until the server restarts with them working. Secrets, backlog snapshots and sprint views are not affected.`);
      }
    })();
  };
  if (atOnce) begin();
  return {
    marker(seq, changeSeq) {
      if (stopped) return;
      if (real) { real.marker(seq, changeSeq); return; }
      waiting = [seq, changeSeq];
      begin();
    },
    heartbeat: () => real?.heartbeat() ?? {},
    runOf: (id) => real?.runOf(id) ?? null,
    runsHint(runs) { real?.runsHint(runs); },
    subscribe(fn) { tell = fn; real?.subscribe?.(fn); },
    stop() { stopped = true; real?.stop(); },
    async idle() { await loading; await real?.idle(); },
  };
}

/**
 * What a beads snapshot and a sprint view are stripped of, best effort: the local static secrets that
 * read, the cloud values held, the device credential, and `more` (deviceSecrets) where all of it can be read.
 */
export function beadsSecretValues(store: CloudSecretStore, readCreds: () => DeviceCredentials | null, local: () => string[], more?: () => { value: string }[]): string[] {
  let values: string[] = [];
  try { values = local(); } catch { /* the token shapes still apply */ }
  const device = readCreds()?.credential;
  const all = new Set([...values, ...store.heldValues(), ...(device ? [device] : [])]);
  // A short password would take ordinary words out of every title.
  try { for (const { value } of more?.() ?? []) if (value.length >= 8) all.add(value); } catch { /* as without them */ }
  return [...all];
}

/** The sprint and member orders of this device. Loaded at once only when it took one before. */
const deviceOrders = (log: (msg: string) => void, store: CloudSecretStore): CloudOrders => lazyOrders(async () => {
  const [{ createCloudOrders }, { createDeviceOrderRunner }] = await Promise.all([import('./cloud-orders.js'), import('./cloud-order-device.js')]);
  const orders: CloudOrders = createCloudOrders({ fetch: (...a) => globalThis.fetch(...a), readCredentials: readDeviceCredentials, log, runner: createDeviceOrderRunner(log), members: { there: memberOrdersThere, load: () => loadMemberOrders(log, store, orders) } });
  return orders;
}, log, memberOrdersThere() || fs.existsSync(path.join(process.env.APRA_FLEET_DATA_DIR ?? FLEET_DIR, 'cloud-orders.json')));
const memberOrdersThere = (): boolean => fs.existsSync(path.join(process.env.APRA_FLEET_DATA_DIR ?? FLEET_DIR, 'cloud-member-orders.json'));

async function loadMemberOrders(log: (msg: string) => void, store: CloudSecretStore, orders: CloudOrders): Promise<MemberOrders> {
  const [{ createMemberOrders }, { createMemberDevice }, { realHeartbeatDeps, sendHeartbeatOnce }] = await Promise.all([import('./cloud-member-orders.js'), import('./cloud-member-device.js'), import('./cloud-device.js')]);
  return createMemberOrders({
    fetch: (...a) => globalThis.fetch(...a), readCredentials: readDeviceCredentials, log, device: createMemberDevice({ log }), secrets: store,
    registered: (cloudId, localId) => store.rememberMember(cloudId, localId),
    heartbeat: () => sendHeartbeatOnce(realHeartbeatDeps(log, undefined, undefined, orders)),
  });
}

/** The stored secrets (no values), local members and repositories of this computer, for CloudSecretSyncDeps.localItems. */
export function localUploadItems(): string[] {
  const members = getAllAgents().filter((a) => a.agentType === 'local');
  return [
    ...credentialList().filter((s) => s.scope === 'persistent').map((s) => `secret ${s.name} ${s.created_at} ${s.network_policy} ${s.allowedMembers} ${s.expiresAt}`),
    ...members.map((a) => `member ${a.id} ${a.friendlyName} ${a.workFolder}`),
    ...getAllAgents().flatMap((a) => (a.gitRepos ?? []).map((r) => `repository ${r}`)),
  ];
}

/** What config.json says now: `apra-fleet cloud sync off` ends every upload at once, not only at the restart. */
const switchedOnInFile = (): boolean => readDeviceSyncSwitch() === 'on';
/** For the backlog, the sprint views and texts: no request while the sync is switched off. */
const uploadFetch: typeof fetch = async (...a) => {
  if (!switchedOnInFile()) throw new Error('the cloud sync is switched off');
  return globalThis.fetch(...a);
};
const uploadCredentials = (): DeviceCredentials | null => (switchedOnInFile() ? readDeviceCredentials() : null);

export const realCloudSecretSyncDeps = (log: (msg: string) => void, store: CloudSecretStore = new CloudSecretStore({ secretsFile: cloudSecretsPath(), log }), secrets = { complete: false }, orders = deviceOrders(log, store), textsSwitch: TextsSwitch = createTextsSwitch({ log, binding: () => { const c = readDeviceCredentials(); return c ? { deviceId: c.deviceId, workspaceId: c.workspaceId } : null; } })): CloudSecretSyncDeps => ({
  sprintTexts: textsSwitch,
  signIns: createCloudSignIns({ store, join: readDeviceCredentials, log, ...signInTimers }),
  hasLeft: () => cloudSyncEnded(() => false) === 'left',
  // The supervisor stops handing files over: the switch, then the outbox.
  onLeft: () => { void import('./cloud-outbox.js').then((m) => m.turnOutboxOff()).catch(() => { /* removed at the next start */ }); },
  onSecretsComplete: (v) => { secrets.complete = v; },
  beads: lazyBeadsSync(async () => {
    const [{ beadsMemberRunner, createCloudBeadsSync }, { createCloneUseCheck }, outbox, { deviceSecrets }] = await Promise.all([import('./cloud-beads-sync.js'), import('./cloud-clone-use.js'), import('./cloud-outbox.js'), import('./cloud-texts-secrets.js')]);
    const secretValues = () => beadsSecretValues(store, readDeviceCredentials, localSecretValuesForRedaction, () => deviceSecrets({ store, readCredentials: readDeviceCredentials }));
    // Cloud device sync runs: the supervisor of this user may hand its backlog export over.
    // Not before a sync that starts while the server runs has all it needs: then its first detection does it.
    if (activeCloudSecretStore() === store) outbox.turnOutboxOn(log);
    const timers = { setTimeout: (fn: () => void, ms: number) => { const t = setTimeout(fn, ms); t.unref?.(); return t; }, clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>) };
    return withOutbox(await withSprintViews(async (refreshProjects) => {
      const [{ createCloudSprintSync, readEndRecord }, { readSupervisorLiveness }, { createCloudSprintTexts, createRoleTextResolver, memberInstruction }, { loadCanonicalAgentSet, probeRemoteAgentHashes, remoteAgentsDir }, { installedAgentRelPath }, { getOsCommands }, { getAgentOS, getAgentShell }] = await Promise.all([
        import('./cloud-sprint-sync.js'), import('../cli/supervisor-liveness.js'), import('./cloud-sprint-texts.js'),
        import('./agent-provisioner.js'), import('../cli/agent-transform.js'), import('../os/index.js'), import('../utils/agent-helpers.js'),
      ]);
      type Provider = Parameters<typeof loadCanonicalAgentSet>[0];
      const agentById = (id: string) => getAllAgents().find((a) => a.id === id) ?? null;
      const canonicalSets = new Map<string, ReturnType<typeof loadCanonicalAgentSet>>();
      // The role a member really used: its installed file, compared with the canonical one by hash.
      const roleText = createRoleTextResolver({
        member: (name) => { const a = getAllAgents().find((x) => x.friendlyName === name); return a ? { id: a.id, provider: a.llmProvider ?? 'claude' } : null; },
        canonical: (provider, role) => {
          if (!canonicalSets.has(provider)) canonicalSets.set(provider, loadCanonicalAgentSet(provider as Provider));
          const rel = installedAgentRelPath(provider as Provider, `${role}.md`);
          return canonicalSets.get(provider)!.find((f) => f.relPath === rel) ?? null;
        },
        agentsDir: (provider) => remoteAgentsDir(provider as Provider),
        probe: async (id, dir) => {
          const a = agentById(id);
          if (!a) return null;
          if (a.agentType === 'local') {
            // A local member uses this user's own home.
            const root = path.join(os.homedir(), dir);
            const out = new Map<string, string>();
            let names: string[] = [];
            try { names = fs.readdirSync(root, { recursive: true }) as string[]; } catch { return out; }
            for (const n of names) {
              try {
                const f = path.join(root, n);
                if (fs.statSync(f).isFile()) out.set(n.replace(/\\/g, '/'), createHash('sha256').update(fs.readFileSync(f)).digest('hex'));
              } catch { /* left out */ }
            }
            return out;
          }
          const { hashes } = await probeRemoteAgentHashes(a, dir);
          return hashes;
        },
        read: async (id, dir, relPath) => {
          const a = agentById(id);
          if (!a) return null;
          if (a.agentType === 'local') { try { return fs.readFileSync(path.join(os.homedir(), dir, relPath), 'utf-8'); } catch { return null; } }
          const r = await getStrategy(a).execCommand(getOsCommands(getAgentOS(a), getAgentShell(a)).readTextFile(`${dir}/${relPath}`), 15000);
          return r.code === 0 ? r.stdout : null;
        },
        now: () => Date.now(),
      });
      const texts = createCloudSprintTexts({
        fetch: uploadFetch,
        // It goes on noting which secrets were here while a text was recorded, also while nothing is sent.
        readCredentials: readDeviceCredentials,
        log,
        setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
        clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
        switch: textsSwitch,
        secretValues: () => deviceSecrets({ store, readCredentials: readDeviceCredentials }),
        secretsLost: () => store.unreadLost,
        secretsReady: () => secrets.complete,
        memberProvider: (name) => { const a = getAllAgents().find((x) => x.friendlyName === name); return a ? a.llmProvider ?? 'claude' : null; },
        roleText,
        instruction: memberInstruction,
        endRecord: (id) => readEndRecord(id),
        refreshProjects,
      });
      // A value that is soon replaced or deleted again is seen while it is there.
      setSecretStoredListener(() => texts.secretsChanged());
      store.onValue = () => texts.secretsChanged();
      return createCloudSprintSync({
        texts,
        fetch: uploadFetch,
        readCredentials: uploadCredentials,
        log,
        setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
        clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
        supervisorPort: () => { const l = readSupervisorLiveness(); return l.state === 'up' ? l.port ?? null : null; },
        secretValues,
        secretsReady: () => secrets.complete,
        userName: () => { try { return os.userInfo().username; } catch { return null; } },
        refreshProjects,
        cloudRunOf: orders.runOf,
      });
    }, (onProjects) => createCloudBeadsSync({
      onProjects,
      fetch: uploadFetch,
      readCredentials: uploadCredentials,
      log,
      setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
      clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      listAgents: getAllAgents,
      // bd runs in the member's work folder through the member's own shell
      // (POSIX or PowerShell, local or remote), with fixed arguments only.
      runOnMember: beadsMemberRunner((agent) => getStrategy(agent).execCommand.bind(getStrategy(agent))),
      cloneUse: createCloneUseCheck(),
      supervisedBacklog: outbox.createSupervisedBacklog({ fetch: (...a) => globalThis.fetch(...a), log }),
      secretValues,
      secretsReady: () => secrets.complete && switchedOnInFile(),
      minUploadIntervalSec: loadUserConfig().cloud?.beadsMinUploadIntervalSec,
    }), log), (handlers) => outbox.createOutboxWatcher({ handlers, log, ...timers }),
    () => { if (!outbox.outboxSwitchOn() && uploadCredentials() && cloudSyncEnded() === null) outbox.turnOutboxOn(log); });
  }, log),
  orders,
  upload: createDeviceUploader({
    fetch: (...a) => globalThis.fetch(...a),
    log,
    listLocalSecrets: () => localSecretsForCloudUpload(),
    deleteLocal: deleteLocalAfterCloudReceipt,
    listAgents: getAllAgents,
    // An authenticated bootstrap reply replaces the pinned command-signing keys.
    onBootstrap: (body, creds) => { captureCommandKeys('bootstrap', body.commandKeys, creds, { log }); },
  }).run,
  localItems: localUploadItems,
  switchedOn: switchedOnInFile,
  fetch: (...a) => globalThis.fetch(...a),
  openSocket: realOpenSocket,
  readCredentials: readDeviceCredentials,
  store,
  changeChannel: loadUserConfig().cloud?.changeChannel,
  log,
  setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => { const t = setInterval(fn, ms); t.unref?.(); return t; },
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
});

/** The guarded start with the real dependencies. `live`: not at a server start (CloudSecretSyncDeps.live). */
export function startCloudSecretSyncIfEnabled(log: (msg: string) => void, live = false): CloudSecretSyncHandle | null {
  return maybeStartCloudSecretSync({
    enabled: () => cloudDeviceSyncEnabled(),
    start: () => startCloudSecretSync({ ...realCloudSecretSyncDeps(log), live }),
    log,
  });
}
