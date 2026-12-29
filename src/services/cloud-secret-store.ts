/**
 * The workspace secrets the cloud attaches to this device (device sync, filled
 * by src/services/cloud-secret-sync.ts).
 *
 * They are held in memory and, with the `secretsFile` option, in a file that
 * only this user can read, with encrypted values (cloud-secret-file.ts), so
 * they work after a restart and without a connection. The value of a temporary
 * secret (`transient` in the manifest) is never written to a file. Values are
 * never logged and never returned to a tool caller. The store exists only
 * while the sync runs, which needs a joined device AND cloud.deviceSync=true
 * in config.json. With no active store every reader in credential-store.ts
 * takes its local path unchanged.
 *
 * What the file says counts from the start of the server, but it is no
 * manifest (manifestKnown stays false until the cloud answered): that a
 * secret is gone is only learned from the cloud.
 *
 * A second file is the list of detached secret ids (no values): a local
 * delete of a cloud secret detaches it on this device and the cloud copy
 * stays, and that must survive a restart. The store also reads the
 * policies this device uploaded secrets with (cloud-upload-state.ts), so a
 * migrated secret keeps its network policy and member limit.
 */
import fs from 'node:fs';
import { cloudDeviceSyncEnabled, readDeviceCredentials } from './cloud-joined.js';
import {
  CLOUD_DETACHED_FILE,
  activeCloudSecretStore,
  cloudDetachOnLocalDelete,
  cloudDetachedPath,
  manifestPolicy,
  readDetachFile,
  setActiveCloudSecretStore,
  writeDetachFile,
  type DetachRecord,
  type ManifestPolicy,
} from './cloud-secret-gate.js';
import {
  deleteSecretFile,
  overwriteSecretFile,
  readSecretFile,
  sameSecretJoin,
  secretFileText,
  sweepSecretTemp,
  writeSecretFile,
  type CopyNote,
  type SecretFileJoin,
  type StoredSecret,
  type Suspension,
} from './cloud-secret-file.js';
import { decryptPassword, encryptPassword } from '../utils/crypto.js';
import { cloudUploadStatePath, readUploadState, UploadStateUnreadableError, type UploadedSecret } from './cloud-upload-state.js';
import { getAllAgents } from './registry.js';

// Declared in modules that load no cloud code, for credential-store.ts.
export {
  CLOUD_DETACHED_FILE,
  activeCloudSecretStore,
  cloudDetachOnLocalDelete,
  cloudDetachedPath,
  cloudDeviceSyncEnabled,
  manifestPolicy,
  setActiveCloudSecretStore,
  type ManifestPolicy,
};

/** One entry of GET /v1/ws/{id}/device/secrets. Metadata only. */
export interface CloudSecretEntry {
  id: string;
  name: string;
  kind: string;
  valueVersion: number;
  /** Epoch ms, or null for no expiry. */
  expiresAt: number | null;
  /** Epoch ms (cloud clock). */
  updatedAt: number;
  /**
   * The secret's policy as the dashboard saved it: allow, confirm or deny.
   * Absent or any other value: deny (fail closed; the cloud always sends it).
   */
  networkPolicy?: unknown;
  /** True: linked to this device, every member of it may use the secret. */
  deviceLinked?: unknown;
  /** Cloud ids of this device's members the secret reaches; the allowed set when deviceLinked is false. */
  members?: unknown;
  /** True: temporary, the value stays in memory. Missing or false: stored. */
  transient?: unknown;
}

/** Missing, null and false mean stored; anything else counts as temporary. */
export function isTemporary(entry: Pick<CloudSecretEntry, 'transient'>): boolean {
  return entry.transient !== undefined && entry.transient !== null && entry.transient !== false;
}

/** True when the entry carries no networkPolicy, or one this device does not know (logged by the sync). */
export function manifestPolicyUnknown(entry: Pick<CloudSecretEntry, 'networkPolicy'>): boolean {
  const p = entry.networkPolicy;
  return p !== 'allow' && p !== 'confirm' && p !== 'deny';
}

/** True when the entry's scope fields are missing or malformed (scope then allows nobody). */
export function manifestScopeMalformed(entry: Pick<CloudSecretEntry, 'deviceLinked' | 'members'>): boolean {
  const { deviceLinked: d, members: m } = entry;
  return typeof d !== 'boolean' || !(Array.isArray(m) && m.every((x) => typeof x === 'string'));
}

interface Held extends StoredSecret {
  value?: string;
  /** When the encrypted value could not be read last (the key file may only be busy). */
  unreadAt?: number;
}

const DECRYPT_RETRY_MS = 30_000;

/** Why the value of a listed secret cannot be used now. */
export type MissingWhy =
  /** pooled or live. */
  | 'kind'
  | 'expired'
  /** The upload state file cannot be read, so its limits are unknown. */
  | 'state'
  /** The cloud refused the credential of this device; asked again soon. */
  | 'refused'
  /** Temporary, and not fetched since the start. */
  | 'temporary'
  /** Not fetched since the start; the last run could not store it. */
  | 'not-stored'
  /** Not fetched yet. */
  | 'not-fetched';

/** The {{secret.NAME}} grammar: a cloud name outside it can never be referenced. */
const TOKEN_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * Value kinds this device resolves. pooled and live are listed in the
 * manifest but their values are not fetched: a live secret is a script, and
 * running a cloud-supplied script is a separate, later step.
 */
export const RESOLVABLE_KINDS = new Set(['static']);

export type CloudLookup =
  | { status: 'none' }
  | { status: 'ambiguous'; updatedAt: number }
  | { status: 'found'; entry: CloudSecretEntry; value?: string; valueVersion?: number; missing?: MissingWhy };

/** A copy of a cloud secret outside the store, whose secret changed or is gone. */
export interface CopyChange { note: CopyNote; member?: string; gone: boolean }

export interface CloudSecretStoreOptions {
  detachFile?: string;
  uploadStateFile?: string;
  now?: () => number;
  listAgents?: () => { id: string; friendlyName: string; cloudMember?: { id: string; deviceId: string } }[];
  joined?: () => { deviceId: string; workspaceId: string; server?: string } | null;
  /** Where the secrets are stored; absent: in memory only. */
  secretsFile?: string;
  /** One line for the log (no value in it). */
  log?: (msg: string) => void;
  /** Replaces the write of the file (tests). */
  writeFile?: (file: string, text: string) => void;
}

export class CloudSecretStore {
  private byId = new Map<string, Held>();
  private hasManifest = false;
  private detached: DetachRecord[] = [];
  private detachMtime = -1;
  private readonly detachFile: string;
  private readonly now: () => number;
  private uploaded = new Map<string, UploadedSecret>();
  /** Cloud member id -> local member id (stable across renames). Names are read at lookup time. */
  private memberIds = new Map<string, string>();
  /** The local members (default: the member registry), read once per question. */
  private readonly listAgents: () => { id: string; friendlyName: string; cloudMember?: { id: string; deviceId: string } }[];
  private readonly uploadStateFile: string;
  /** The file of the detached secrets is there but could not be read. */
  private detachUnread = false;
  /** Set while the upload state file exists but cannot be read: no cloud value resolves (fail closed). */
  private stateError: UploadStateUnreadableError | null = null;

  /** The current join (default: the device credentials file); null when not joined or unreadable. */
  private readonly joined: () => { deviceId: string; workspaceId: string; server?: string } | null;

  private readonly secretsFile: string | undefined;
  private readonly note: (msg: string) => void;
  private readonly writeFile: (file: string, text: string) => void;
  /** The join the held secrets belong to. */
  private join: SecretFileJoin | null = null;
  /** The text on disk, as far as known; null: no file. */
  private onDisk: string | null = null;
  private dirty = false;
  private writeFailed = false;
  /** The file was there and could not be read: the cloud's rules are unknown until it answers. */
  private damaged = false;
  /** The file was written without the values, because storing them had failed. */
  private wasUnstored = false;
  private suspended: Suspension | null = null;
  /** Memory only, and only to redact: a value that expired here can still work at its service. */
  private readonly expiredValues = new Map<string, string>();
  /** How many values were dropped here before this process could read them: nobody can look for them in a text. */
  unreadLost = 0;
  private copies: CopyNote[] = [];
  /** Counts a value that goes unread, and tells it at once, so no text that could show it waits any longer. */
  private lose(n: number): void {
    if (n === 0) return;
    this.unreadLost += n;
    try { this.onValue?.(); } catch { /* never fails the store */ }
  }
  /** Ids the last manifest listed, also those of entries that were not understood. */
  private listedIds = new Set<string>();
  /** Called when something other than a pull changed the secrets (a detach here). */
  onLocalChange: (() => void) | null = null;
  /** Called after a fetched value was taken, before a later pull can replace it. */
  onValue: (() => void) | null = null;

  constructor(opts: CloudSecretStoreOptions = {}) {
    this.secretsFile = opts.secretsFile;
    this.note = opts.log ?? (() => {});
    this.writeFile = opts.writeFile ?? writeSecretFile;
    this.listAgents = opts.listAgents ?? getAllAgents;
    this.joined = opts.joined ?? (() => { try { return readDeviceCredentials(); } catch { return null; } });
    this.detachFile = opts.detachFile ?? cloudDetachedPath();
    this.now = opts.now ?? (() => Date.now());
    this.uploadStateFile = opts.uploadStateFile ?? cloudUploadStatePath();
    this.loadSecrets();
    this.reloadDetached(true);
    this.loadUploadState();
  }

  // --- The file ---

  private loadSecrets(): void {
    if (!this.secretsFile) return;
    const j = this.joined();
    if (!j || j.server === undefined) return;
    this.join = { server: j.server, workspaceId: j.workspaceId, deviceId: j.deviceId };
    sweepSecretTemp(this.secretsFile);
    const read = readSecretFile(this.secretsFile);
    if (read.state === 'none') return;
    if (read.state === 'damaged') {
      this.damaged = true;
      this.onDisk = '';
      this.note('cloud secret sync: the file with the stored cloud secrets cannot be read; no secret is used until the cloud has sent its list again');
      return;
    }
    if (!sameSecretJoin(read.content.join, this.join)) {
      this.onDisk = '';
      this.note('cloud secret sync: the stored cloud secrets belong to another device or workspace; they are deleted');
      this.markDirty();
      this.flush();
      return;
    }
    for (const e of read.content.entries) this.byId.set(e.entry.id, isTemporary(e.entry) ? { entry: e.entry } : { ...e });
    this.suspended = read.content.refused ?? null;
    this.copies = read.content.copies;
    this.wasUnstored = read.content.unstored === true;
    this.onDisk = secretFileText(read.content);
  }

  private markDirty(): void {
    this.dirty = true;
  }

  /**
   * Writes what changed since the last write, in one step. When that fails, the
   * same list without the values is put over the old file (which may hold a
   * value or a rule that no longer counts), and the next flush tries again. So
   * a start before that knows the limits of every name. Never throws.
   */
  flush(): void {
    if (!this.dirty || !this.secretsFile || !this.join) return;
    // The rules of a damaged file are replaced by a manifest only.
    if (this.rulesUnknown()) return;
    let complete = true;
    const entries: StoredSecret[] = [];
    for (const h of this.byId.values()) {
      const out: StoredSecret = { entry: h.entry };
      if (!isTemporary(h.entry)) {
        if (h.enc === undefined && h.value !== undefined) {
          try { h.enc = encryptPassword(h.value); } catch { complete = false; }
        }
        if (h.enc !== undefined) { out.enc = h.enc; out.valueVersion = h.valueVersion; }
      }
      entries.push(out);
    }
    try {
      if (entries.length === 0 && this.copies.length === 0) {
        if (this.onDisk !== null) deleteSecretFile(this.secretsFile);
        this.onDisk = null;
      } else {
        const text = secretFileText({ join: this.join, ...(this.suspended ? { refused: this.suspended } : {}), entries, copies: this.copies });
        if (text !== this.onDisk) this.writeFile(this.secretsFile, text);
        this.onDisk = text;
      }
    } catch {
      complete = false;
      const text = secretFileText({
        join: this.join, ...(this.suspended ? { refused: this.suspended } : {}), unstored: true, entries: entries.map(({ entry }) => ({ entry })), copies: this.copies,
      });
      try {
        if (text !== this.onDisk) overwriteSecretFile(this.secretsFile, text);
        this.onDisk = text;
      } catch { /* tried again at the next flush */ this.onDisk = ''; }
    }
    this.dirty = !complete;
    if (!complete && !this.writeFailed) this.note('cloud secret sync: the cloud secrets could not be stored on this computer (the disk is full, another program holds the file, or the folder takes no file permissions); until that is fixed they are gone after a restart without a connection. Storing them is tried again');
    this.writeFailed = !complete;
  }

  /** True when the last write or removal of the file failed. */
  storePending(): boolean {
    return this.dirty;
  }

  /** The join of the held secrets, when known. */
  joinIds(): SecretFileJoin | null {
    return this.join;
  }

  /**
   * The sync talks to the cloud as `join` now. Secrets of another join are
   * dropped, from the file too. True when that was another one.
   */
  bindJoin(join: SecretFileJoin): boolean {
    const other = this.join !== null && !sameSecretJoin(this.join, join);
    if (other) this.wipe();
    this.join = { server: join.server, workspaceId: join.workspaceId, deviceId: join.deviceId };
    return other;
  }

  /** True while the file is damaged and the cloud has not sent its list yet: no secret may be used. */
  rulesUnknown(): boolean {
    return this.damaged && !this.hasManifest;
  }

  /** The cloud refused the credential: no value is given out, and nothing is deleted. */
  suspend(s: Suspension): void {
    this.suspended = s;
    this.markDirty();
    this.flush();
  }

  /** The cloud accepts the credential (again). */
  resume(): void {
    if (!this.suspended) return;
    this.suspended = null;
    this.markDirty();
    this.flush();
  }

  suspension(): Suspension | null {
    return this.suspended;
  }

  /** The value of a held secret, read from its encrypted form when needed. */
  private valueOf(h: Held): string | undefined {
    if (h.value !== undefined || h.enc === undefined) return h.value;
    if (h.unreadAt !== undefined && this.now() - h.unreadAt < DECRYPT_RETRY_MS && this.now() >= h.unreadAt) return undefined;
    try { h.value = decryptPassword(h.enc); delete h.unreadAt; } catch { h.unreadAt = this.now(); }
    return h.value;
  }

  private isExpired(e: CloudSecretEntry): boolean {
    return e.expiresAt !== null && this.now() >= e.expiresAt;
  }

  /** Deletes the values of expired secrets. */
  dropExpired(): void {
    for (const h of this.byId.values()) {
      if (!this.isExpired(h.entry) || (h.value === undefined && h.enc === undefined)) continue;
      const value = this.valueOf(h);
      if (value !== undefined) this.expiredValues.set(value, `${h.entry.id}@${h.valueVersion ?? ''}`);
      this.dropValue(h.entry.id);
    }
    this.flush();
  }

  /** When the next held value expires. */
  nextExpiry(): number | null {
    let next: number | null = null;
    for (const h of this.byId.values()) {
      if (h.entry.expiresAt === null || (h.value === undefined && h.enc === undefined)) continue;
      if (next === null || h.entry.expiresAt < next) next = h.entry.expiresAt;
    }
    return next;
  }

  // --- Sign-ins and other copies made from a cloud secret ---

  /** What is known of the secret `id`. listed: the last manifest names it, whether or not its entry was understood. */
  secretById(id: string): { entry?: CloudSecretEntry; detached: boolean; listed: boolean } {
    this.reloadDetached();
    const h = this.byId.get(id);
    return { ...(h ? { entry: h.entry } : {}), detached: this.isDetached(id), listed: !!h || this.listedIds.has(id) };
  }

  /** The value of `id`, by the rules of lookup() for its name. */
  usableValue(id: string): { value: string; valueVersion: number } | null {
    const h = this.byId.get(id);
    if (!h || this.isExpired(h.entry)) return null;
    const hit = this.lookup(h.entry.name);
    if (hit.status !== 'found' || hit.entry.id !== id || hit.value === undefined) return null;
    return { value: hit.value, valueVersion: hit.valueVersion ?? h.entry.valueVersion };
  }

  /** The cloud ids known for a local member; empty when it is not known. */
  cloudIdsOfMember(localId: string): string[] {
    return [...this.memberIds].filter(([, l]) => l === localId).map(([c]) => c);
  }

  /** Notes that a copy of a cloud secret was put somewhere; without `cloud` that place now holds something else. */
  noteCopy(cloud: { id: string; valueVersion: number } | undefined, name: string, use: CopyNote['use'], memberId?: string): void {
    const rest = this.copies.filter((c) => c.use !== use || c.memberId !== memberId);
    if (!cloud && rest.length === this.copies.length) return;
    this.copies = cloud ? [...rest, { id: cloud.id, name, valueVersion: cloud.valueVersion, use, ...(memberId !== undefined ? { memberId } : {}) }] : rest;
    this.markDirty();
    this.flush();
  }

  /** The noted copies whose secret has a new value, or is gone, since the last call. */
  takeCopyChanges(): CopyChange[] {
    if (!this.hasManifest || this.copies.length === 0) return [];
    const names = this.nameIndex();
    const out: CopyChange[] = [];
    const kept: CopyNote[] = [];
    for (const c of this.copies) {
      if (c.memberId !== undefined && names.size > 0 && !names.has(c.memberId)) continue;
      const e = this.byId.get(c.id)?.entry;
      const gone = !e && !this.listedIds.has(c.id);
      if (gone || (e && e.valueVersion !== c.valueVersion)) out.push({ note: c, ...(c.memberId !== undefined ? { member: names.get(c.memberId) ?? c.memberId } : {}), gone });
      if (!gone) kept.push(e ? { ...c, valueVersion: e.valueVersion } : c);
    }
    if (JSON.stringify(kept) !== JSON.stringify(this.copies)) { this.copies = kept; this.markDirty(); this.flush(); }
    return out;
  }

  /** Reads the upload state; an unreadable file blocks every cloud value until it reads again. */
  private loadUploadState(): void {
    try {
      const state = readUploadState(this.uploadStateFile);
      const join = this.joined();
      // A state from another device or workspace (a re-join) holds nothing for this one.
      const foreign = !!state.binding && !!join && (state.binding.deviceId !== join.deviceId || state.binding.workspaceId !== join.workspaceId);
      this.uploaded = foreign ? new Map() : new Map(Object.entries(state.secrets.uploaded));
      // Each local member's claim: its record (for this device) first, then the upload state.
      const claims = new Map<string, Set<string>>();
      const claim = (cloudId: string, localId: string) => claims.set(cloudId, new Set([...(claims.get(cloudId) ?? []), localId]));
      const fromRecord = new Set<string>();
      for (const a of this.agents()) {
        if (a.cloudMember && typeof a.cloudMember.id === 'string' && (!join || a.cloudMember.deviceId === join.deviceId)) { claim(a.cloudMember.id, a.id); fromRecord.add(a.id); }
      }
      if (!foreign) for (const [localId, m] of Object.entries(state.members)) if (m.cloudId && !fromRecord.has(localId)) claim(m.cloudId, localId);
      // A cloud id two local members claim names neither (the sync reports it).
      this.memberIds = new Map([...claims].filter(([, who]) => who.size === 1).map(([cloudId, who]) => [cloudId, [...who][0]]));
      this.stateError = null;
    } catch (err) {
      if (!(err instanceof UploadStateUnreadableError)) throw err;
      this.stateError = err;
    }
  }

  /**
   * While blocked by an unreadable upload state file, tries it again (the
   * sync calls this before each pull, so a fixed file needs no restart).
   * Returns the error while still blocked, else null.
   */
  retryUploadState(): UploadStateUnreadableError | null {
    if (this.stateError) this.loadUploadState();
    return this.stateError;
  }

  /**
   * The policy and members this device uploaded cloud secret `id` with, if it
   * did. Members recorded as local member ids come back as their current
   * names (a renamed member keeps its place); an id no member has any more
   * is left out, so it allows fewer, never more.
   */
  uploadedPolicy(id: string): UploadedSecret | undefined {
    const rec = this.uploaded.get(id);
    if (!rec || rec.memberIds === undefined) return rec;
    if (rec.memberIds === '*') return { ...rec, members: '*' };
    const byId = this.nameIndex();
    const names: string[] = [];
    for (const localId of rec.memberIds) {
      const n = byId.get(localId);
      if (n !== undefined && !names.includes(n)) names.push(n);
    }
    return { ...rec, members: names };
  }

  private agents(): { id: string; friendlyName: string; cloudMember?: { id: string; deviceId: string } }[] {
    try { const list = this.listAgents(); return Array.isArray(list) ? list : []; } catch { return []; }
  }

  /** Local member id -> current name (an unreadable registry names nobody: fewer, never more). */
  private nameIndex(): Map<string, string> {
    return new Map(this.agents().map((a) => [a.id, a.friendlyName]));
  }

  /** Forgets every recorded upload policy (the upload state started over after a re-join). */
  forgetUploaded(): void {
    this.uploaded = new Map();
  }

  /** Records (in memory) the policy a secret was uploaded with; the upload state file holds it across restarts. */
  rememberUploaded(id: string, rec: UploadedSecret): void {
    this.uploaded.set(id, rec);
  }

  /** Records (in memory) the cloud id of a local member; the upload state file holds it across restarts. */
  rememberMember(cloudId: string, localId: string): void {
    this.memberIds.set(cloudId, localId);
  }

  /**
   * Replaces the cloud member id -> local member id map (each upload pass,
   * with only the members that still exist here), so a removed member's
   * cloud id no longer names anyone. A rename changes nothing here.
   */
  replaceMembers(map: Map<string, string>): void {
    this.memberIds = new Map(map);
  }

  /**
   * The member scope the cloud gives an entry, as local member names:
   * deviceLinked true -> every member ('*'); false -> the listed members this
   * device can name (an id it cannot map is left out, so it allows fewer, not
   * more; an empty list allows nobody). Missing or malformed fields allow
   * nobody (fail closed; the cloud always sends both).
   */
  manifestScope(entry: CloudSecretEntry): string[] | '*' {
    if (manifestScopeMalformed(entry)) return [];
    if (entry.deviceLinked === true) return '*';
    const byId = this.nameIndex();
    const names: string[] = [];
    for (const id of entry.members as string[]) {
      const localId = this.memberIds.get(id);
      const n = localId === undefined ? undefined : byId.get(localId);
      if (n !== undefined && !names.includes(n)) names.push(n);
    }
    return names;
  }

  /** True once the cloud sent its list since the start (the file does not count). */
  manifestKnown(): boolean {
    return this.hasManifest;
  }

  /** Every manifest entry of this name, attached or detached here (the upload checks both). */
  manifestNamed(name: string): { entry: CloudSecretEntry; detached: boolean }[] {
    this.reloadDetached();
    return [...this.byId.values()].filter((h) => h.entry.name === name).map((h) => ({ entry: h.entry, detached: this.isDetached(h.entry.id) }));
  }

  /** Every entry of the current manifest. */
  manifestEntries(): CloudSecretEntry[] {
    return [...this.byId.values()].map((h) => h.entry);
  }

  /** The ids in the current manifest. */
  manifestIds(): Set<string> {
    return new Set(this.byId.keys());
  }

  /** Re-reads the detach file when another process (the CLI) changed it. */
  private reloadDetached(force = false): void {
    let mtime = 0;
    let unread = false;
    try { mtime = fs.statSync(this.detachFile).mtimeMs; } catch (err: any) { unread = err?.code !== 'ENOENT'; }
    if (!force && !unread && !this.detachUnread && mtime === this.detachMtime) return;
    const read = mtime === 0 ? [] : readDetachFile(this.detachFile, () => { unread = true; });
    this.detachUnread = unread;
    // What is known stays; it is read again at the next question.
    if (unread) return;
    this.detachMtime = mtime;
    this.detached = read;
    this.bindDetached();
    // A secret detached here is deleted here, also before the cloud answered.
    for (const h of this.byId.values()) if (this.isDetached(h.entry.id)) this.dropValue(h.entry.id);
    if (this.dirty) this.flush();
  }

  /** The file that the limits of this computer are in and that cannot be read now, or null. */
  unreadFile(): string | null {
    this.reloadDetached(true);
    if (this.detachUnread) return this.detachFile;
    return this.retryUploadState() ? this.uploadStateFile : null;
  }

  private saveDetached(): void {
    writeDetachFile(this.detachFile, this.detached);
    try { this.detachMtime = fs.statSync(this.detachFile).mtimeMs; } catch { /* re-read next time */ }
  }

  /**
   * Once a manifest is known: a name-only record becomes one record per id of
   * that name, and a record whose id left the manifest is dropped (a cloud
   * delete or detach ends it; a later attach of the same secret is the
   * owner's explicit choice).
   */
  private bindDetached(): void {
    if (!this.hasManifest) return;
    const next: DetachRecord[] = [];
    for (const r of this.detached) {
      if (r.id !== undefined) {
        if (this.byId.has(r.id)) next.push(r);
        continue;
      }
      for (const h of this.byId.values()) {
        if (h.entry.name === r.name) next.push({ id: h.entry.id, name: r.name, at: r.at });
      }
    }
    const changed = JSON.stringify(next) !== JSON.stringify(this.detached);
    this.detached = next;
    for (const r of next) if (r.id) this.dropValue(r.id);
    if (changed) {
      try { this.saveDetached(); } catch { /* kept in memory; written at the next change */ }
    }
  }

  /** By id; a record with a name only (from the command line) counts for the name until it is bound to ids. */
  private isDetached(id: string): boolean {
    const name = this.byId.get(id)?.entry.name;
    return this.detached.some((r) => (r.id !== undefined ? r.id === id : r.name === name));
  }

  /**
   * Replaces the manifest. Values of ids that left it are dropped. Returns
   * the entries whose value must be fetched (resolvable kind, not detached,
   * value missing or of another valueVersion). A value that is still current is
   * kept, also when the secret changed between stored and temporary. The file
   * is written before a new value is fetched, so an old value never counts as
   * the new one after a crash. `listedIds`: every id the cloud named.
   */
  applyManifest(entries: CloudSecretEntry[], listedIds: string[] = []): CloudSecretEntry[] {
    const next = new Map<string, Held>();
    for (const e of entries) {
      const prev = this.byId.get(e.id);
      const held: Held = { entry: e };
      if (prev && prev.valueVersion === e.valueVersion && this.valueOf(prev) !== undefined) {
        held.value = prev.value;
        held.valueVersion = prev.valueVersion;
        if (!isTemporary(e) && prev.enc !== undefined) held.enc = prev.enc;
      } else if (prev?.enc !== undefined && prev.valueVersion === e.valueVersion && !isTemporary(e)) {
        // It cannot be decrypted right now (the key file may only be busy): still the current value.
        held.enc = prev.enc;
        held.valueVersion = prev.valueVersion;
        held.unreadAt = prev.unreadAt;
      }
      next.set(e.id, held);
    }
    // An unread value that is not the current one any more is gone for good.
    const unread = [...this.byId].filter(([id, prev]) => prev.enc !== undefined && next.get(id)?.enc === undefined && this.valueOf(prev) === undefined).length;
    this.byId = next;
    this.lose(unread);
    this.listedIds = new Set([...listedIds, ...next.keys()]);
    this.hasManifest = true;
    this.damaged = false;
    this.markDirty();
    this.reloadDetached(true);
    this.flush();
    return this.missingValues();
  }

  /** Entries whose value should be here but is not. */
  missingValues(): CloudSecretEntry[] {
    const out: CloudSecretEntry[] = [];
    if (this.stateError) return out;
    for (const h of this.byId.values()) {
      if (!RESOLVABLE_KINDS.has(h.entry.kind) || this.isDetached(h.entry.id) || !TOKEN_NAME_RE.test(h.entry.name)) continue;
      if (this.isExpired(h.entry)) continue;
      if (this.valueOf(h) === undefined || h.valueVersion !== h.entry.valueVersion) out.push(h.entry);
    }
    return out;
  }

  /** Takes a fetched value; flush() stores it. */
  setValue(id: string, valueVersion: number, value: string): void {
    const h = this.byId.get(id);
    if (!h || this.isDetached(id)) return;
    // The same version again is the same value, so nothing is lost.
    if (h.enc !== undefined && h.valueVersion !== valueVersion && this.valueOf(h) === undefined) this.unreadLost++;
    h.value = value;
    h.valueVersion = valueVersion;
    delete h.enc;
    delete h.unreadAt;
    this.markDirty();
    try { this.onValue?.(); } catch { /* never fails the pull */ }
  }

  dropValue(id: string): void {
    const h = this.byId.get(id);
    if (!h || (h.value === undefined && h.enc === undefined)) return;
    const unread = this.valueOf(h) === undefined;
    delete h.value; delete h.valueVersion; delete h.enc; delete h.unreadAt;
    this.markDirty();
    if (unread) this.lose(1);
  }

  /**
   * Names that two attached manifest entries share. The contract makes names
   * unique per device but not transactionally: such a name is refused (lookup
   * answers ambiguous, nothing resolves) and the sync reports it.
   */
  duplicateNames(): string[] {
    this.reloadDetached();
    const seen = new Set<string>();
    const dup = new Set<string>();
    for (const h of this.byId.values()) {
      if (this.isDetached(h.entry.id)) continue;
      if (seen.has(h.entry.name)) dup.add(h.entry.name); else seen.add(h.entry.name);
    }
    return [...dup].sort();
  }

  /** The attached (not detached) cloud secret of this name: matched by name only here, to resolve a placeholder. */
  lookup(name: string): CloudLookup {
    this.reloadDetached();
    const hits = [...this.byId.values()].filter((h) => h.entry.name === name && !this.isDetached(h.entry.id));
    if (hits.length === 0) return { status: 'none' };
    if (hits.length > 1) return { status: 'ambiguous', updatedAt: Math.max(...hits.map((h) => h.entry.updatedAt)) };
    const { entry } = hits[0];
    const missing = this.missingWhy(hits[0]);
    return { status: 'found', entry, value: missing ? undefined : hits[0].value, ...(missing ? { missing } : { valueVersion: hits[0].valueVersion }) };
  }

  private missingWhy(h: Held): MissingWhy | null {
    if (!RESOLVABLE_KINDS.has(h.entry.kind)) return 'kind';
    if (this.isExpired(h.entry)) return 'expired';
    // The limits of migrated secrets are unknown: no cloud value is given out.
    if (this.stateError) return 'state';
    if (this.suspended) return 'refused';
    if (this.valueOf(h) !== undefined) return null;
    return isTemporary(h.entry) ? 'temporary' : this.wasUnstored && !this.hasManifest ? 'not-stored' : 'not-fetched';
  }

  /** A local delete: detaches every attached cloud secret of this name here. True when one was attached. */
  detachName(name: string): boolean {
    this.reloadDetached();
    const hits = [...this.byId.values()].filter((h) => h.entry.name === name && !this.isDetached(h.entry.id));
    if (hits.length === 0) return false;
    const at = this.now();
    for (const h of hits) {
      this.detached.push({ id: h.entry.id, name, at });
      this.dropValue(h.entry.id);
    }
    this.saveDetached();
    this.flush();
    this.onLocalChange?.();
    return true;
  }

  /** Stores what is new and forgets everything held in memory (the sync stopped). The next start reads the file; nothing changes it from here on. */
  clear(): void {
    this.flush();
    this.byId.clear();
    this.listedIds.clear();
    this.hasManifest = false;
    this.dirty = false;
    this.join = null;
  }

  /** Deletes every secret, from memory and from the file. */
  wipe(): void {
    const unread = [...this.byId.values()].filter((h) => h.enc !== undefined && this.valueOf(h) === undefined).length;
    this.byId.clear();
    this.listedIds.clear();
    this.copies = [];
    this.suspended = null;
    this.damaged = false;
    this.hasManifest = false;
    this.markDirty();
    this.flush();
    this.lose(unread);
  }

  /** Every value held in memory, for redacting text that leaves the device (the cloud beads snapshot). Never logged. */
  heldValues(): string[] {
    const out: string[] = [...this.expiredValues.keys()];
    for (const h of this.byId.values()) { const v = this.valueOf(h); if (v !== undefined) out.push(v); }
    return out;
  }

  /**
   * heldValues with a mark for each value (its secret and version). Throws when
   * a stored value cannot be decrypted now: a caller that must not miss one waits.
   */
  heldSecrets(): { value: string; mark: string }[] {
    const out = [...this.expiredValues].map(([value, mark]) => ({ value, mark }));
    for (const h of this.byId.values()) {
      const value = this.valueOf(h);
      if (value !== undefined) out.push({ value, mark: `${h.entry.id}@${h.valueVersion ?? ''}` });
      else if (h.enc !== undefined) throw Object.assign(new Error('a stored cloud secret cannot be decrypted'), { code: 'secret_unreadable' });
    }
    return out;
  }

  /** Test helper: how many values are held in memory. */
  heldValueCount(): number {
    let n = 0;
    for (const h of this.byId.values()) if (this.valueOf(h) !== undefined) n++;
    return n;
  }
}
