/**
 * In-memory store of the workspace secrets the cloud attaches to this device
 * (device sync, filled by src/services/cloud-secret-sync.ts).
 *
 * Values live in this process's memory only: never written to disk, never
 * logged, never returned to a tool caller. The store exists only while the
 * sync runs, which needs a joined device AND cloud.deviceSync=true in
 * config.json. With no active store every reader in credential-store.ts takes
 * its local path unchanged.
 *
 * The one file kept on disk is the list of detached secret ids (no values):
 * a local delete of a cloud secret detaches it on this device and the cloud
 * copy stays, and that must survive a restart. The store also reads the
 * policies this device uploaded secrets with (cloud-upload-state.ts), so a
 * migrated secret keeps its network policy and member limit.
 */
import fs from 'node:fs';
import path from 'node:path';
import { FLEET_DIR } from '../paths.js';
import { enforceOwnerOnly } from '../utils/file-permissions.js';
import { cloudDeviceSyncSwitchOn } from './user-config.js';
import { readDeviceCredentials } from './cloud-device.js';
import { cloudUploadStatePath, readUploadState, UploadStateUnreadableError, type UploadedSecret } from './cloud-upload-state.js';
import { getAllAgents } from './registry.js';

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
}

export type ManifestPolicy = 'allow' | 'confirm' | 'deny';

/** The policy a manifest entry gives: allow, confirm or deny; absent or unknown -> deny (fail closed). */
export function manifestPolicy(entry: Pick<CloudSecretEntry, 'networkPolicy'>): ManifestPolicy {
  const p = entry.networkPolicy;
  return p === 'allow' || p === 'confirm' || p === 'deny' ? p : 'deny';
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

interface Held {
  entry: CloudSecretEntry;
  value?: string;
  valueVersion?: number;
}

/** A detach record: by id once known; a CLI delete records the name only (bound to ids at the next read). */
interface DetachRecord {
  id?: string;
  name: string;
  at: number;
}

export const CLOUD_DETACHED_FILE = 'cloud-detached-secrets.json';

/** Same folder as credentials.json. */
export function cloudDetachedPath(): string {
  return path.join(process.env.APRA_FLEET_DATA_DIR ?? FLEET_DIR, CLOUD_DETACHED_FILE);
}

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
  | { status: 'found'; entry: CloudSecretEntry; value?: string };

function readDetachFile(file: string): DetachRecord[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as { detached?: unknown };
    if (!Array.isArray(parsed?.detached)) return [];
    return parsed.detached.filter((r): r is DetachRecord =>
      !!r && typeof r === 'object'
      && typeof (r as DetachRecord).name === 'string'
      && typeof (r as DetachRecord).at === 'number'
      && ((r as DetachRecord).id === undefined || typeof (r as DetachRecord).id === 'string'));
  } catch {
    return [];
  }
}

function writeDetachFile(file: string, records: DetachRecord[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, detached: records }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
    enforceOwnerOnly(file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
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
  /** Set while the upload state file exists but cannot be read: no cloud value resolves (fail closed). */
  private stateError: UploadStateUnreadableError | null = null;

  /** The current join (default: the device credentials file); null when not joined or unreadable. */
  private readonly joined: () => { deviceId: string; workspaceId: string } | null;

  constructor(opts: { detachFile?: string; uploadStateFile?: string; now?: () => number; listAgents?: () => { id: string; friendlyName: string; cloudMember?: { id: string; deviceId: string } }[]; joined?: () => { deviceId: string; workspaceId: string } | null } = {}) {
    this.listAgents = opts.listAgents ?? getAllAgents;
    this.joined = opts.joined ?? (() => { try { return readDeviceCredentials(); } catch { return null; } });
    this.detachFile = opts.detachFile ?? cloudDetachedPath();
    this.now = opts.now ?? (() => Date.now());
    this.uploadStateFile = opts.uploadStateFile ?? cloudUploadStatePath();
    this.reloadDetached(true);
    this.loadUploadState();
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

  /** True once a manifest was applied since the last clear. */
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
    try { mtime = fs.statSync(this.detachFile).mtimeMs; } catch { mtime = 0; }
    if (!force && mtime === this.detachMtime) return;
    this.detachMtime = mtime;
    this.detached = mtime === 0 ? [] : readDetachFile(this.detachFile);
    this.bindDetached();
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

  private isDetached(id: string): boolean {
    return this.detached.some((r) => r.id === id);
  }

  /**
   * Replaces the manifest. Values of ids that left it are dropped. Returns
   * the entries whose value must be fetched (resolvable kind, not detached,
   * value missing or of another valueVersion).
   */
  applyManifest(entries: CloudSecretEntry[]): CloudSecretEntry[] {
    const next = new Map<string, Held>();
    for (const e of entries) {
      const prev = this.byId.get(e.id);
      const keep = prev && prev.valueVersion === e.valueVersion && prev.value !== undefined;
      next.set(e.id, keep ? { entry: e, value: prev.value, valueVersion: prev.valueVersion } : { entry: e });
    }
    this.byId = next;
    this.hasManifest = true;
    this.reloadDetached(true);
    return this.missingValues();
  }

  /** Entries whose value should be here but is not. */
  missingValues(): CloudSecretEntry[] {
    const out: CloudSecretEntry[] = [];
    if (this.stateError) return out;
    for (const h of this.byId.values()) {
      if (!RESOLVABLE_KINDS.has(h.entry.kind) || this.isDetached(h.entry.id) || !TOKEN_NAME_RE.test(h.entry.name)) continue;
      if (h.value === undefined || h.valueVersion !== h.entry.valueVersion) out.push(h.entry);
    }
    return out;
  }

  setValue(id: string, valueVersion: number, value: string): void {
    const h = this.byId.get(id);
    if (!h || this.isDetached(id)) return;
    h.value = value;
    h.valueVersion = valueVersion;
  }

  dropValue(id: string): void {
    const h = this.byId.get(id);
    if (h) { delete h.value; delete h.valueVersion; }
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
    // The limits of migrated secrets are unknown: resolve no cloud value.
    if (this.stateError) return { status: 'none' };
    this.reloadDetached();
    const hits = [...this.byId.values()].filter((h) => h.entry.name === name && !this.isDetached(h.entry.id));
    if (hits.length === 0) return { status: 'none' };
    if (hits.length > 1) return { status: 'ambiguous', updatedAt: Math.max(...hits.map((h) => h.entry.updatedAt)) };
    return { status: 'found', entry: hits[0].entry, value: hits[0].value };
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
    return true;
  }

  /** Forgets every value (the sync stopped or the credential was refused). */
  clear(): void {
    this.byId.clear();
    this.hasManifest = false;
  }

  /** Every value held in memory, for redacting text that leaves the device (the cloud beads snapshot). Never logged. */
  heldValues(): string[] {
    const out: string[] = [];
    for (const h of this.byId.values()) if (h.value !== undefined) out.push(h.value);
    return out;
  }

  /** Test helper: how many values are held in memory. */
  heldValueCount(): number {
    let n = 0;
    for (const h of this.byId.values()) if (h.value !== undefined) n++;
    return n;
  }
}

let active: CloudSecretStore | null = null;

/** The store of the running sync, or null (not joined, switch off, or not started). */
export function activeCloudSecretStore(): CloudSecretStore | null {
  return active;
}

export function setActiveCloudSecretStore(store: CloudSecretStore | null): void {
  active = store;
}

/**
 * True when cloud device sync applies to this device: cloud.deviceSync is on
 * AND the device is joined. The switch is read first, so a device with it off
 * never reads the device credential file.
 */
export function cloudDeviceSyncEnabled(
  switchOn: () => boolean = cloudDeviceSyncSwitchOn,
  joined: () => boolean = () => readDeviceCredentials() !== null,
): boolean {
  return switchOn() && joined();
}

/**
 * A local delete of `name`. In the server (sync running) it detaches the
 * cloud secret of that name and answers whether one was attached. In another
 * process (the CLI), which cannot see the cloud manifest, it records a
 * name-only detach (bound by the server at its next read) only when a local
 * secret of that name was deleted and sync applies to this device, and
 * answers false. A name that exists nowhere locally records nothing, so a
 * mistyped name is reported as not found. Otherwise it does nothing.
 */
export function cloudDetachOnLocalDelete(
  name: string,
  deletedLocally: boolean,
  enabled: () => boolean = () => cloudDeviceSyncEnabled(),
): boolean {
  const store = activeCloudSecretStore();
  if (store) return store.detachName(name);
  if (!deletedLocally || !enabled()) return false;
  const file = cloudDetachedPath();
  const records = readDetachFile(file);
  if (!records.some((r) => r.id === undefined && r.name === name)) {
    records.push({ name, at: Date.now() });
    writeDetachFile(file, records);
  }
  return false;
}
