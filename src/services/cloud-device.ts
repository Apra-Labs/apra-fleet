/**
 * Cloud device identity: the credentials `apra-fleet join` stores, the
 * device facts it reports, and the heartbeat that keeps the device marked
 * Connected in the cloud dashboard.
 *
 * Cloud contract:
 *  - POST {server}/v1/devices/join {joinToken, installId, facts, defaultMemberFolder}
 *    -> {workspaceId, device, credential, defaultMember}
 *  - POST {server}/v1/ws/{workspaceId}/device/heartbeat (Bearer credential)
 *    {facts?} -> {serverTime}
 * Both bodies are strict on the server: send only the fields below.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FLEET_DIR } from '../paths.js';
import { serverVersion } from '../version.js';
import { restrictToOwner, type OwnerOnlyDeps } from '../utils/owner-only-fs.js';

export const HUB_CREDENTIALS_PATH = path.join(FLEET_DIR, 'hub-credentials.json');
export const INSTALL_ID_PATH = path.join(FLEET_DIR, 'install-id');
export const DEFAULT_CLOUD_SERVER = 'https://api.fleet.apralabs.com';
export const HEARTBEAT_INTERVAL_MS = 2 * 60 * 1000;
const HEARTBEAT_TIMEOUT_MS = 30 * 1000;
const INSTALL_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export interface DeviceCredentials {
  server: string;
  workspaceId: string;
  deviceId: string;
  installId: string;
  credential: string;
}

export type DeviceOs = 'windows' | 'macos' | 'linux';

export interface DeviceFacts {
  hostname: string;
  osUser: string;
  os: DeviceOs;
  osVersion: string;
  arch: string;
  homeDir: string;
  agentVersion: string;
  llmProviders: { provider: string; version?: string }[];
}

export function mapPlatform(platform: NodeJS.Platform): DeviceOs | null {
  if (platform === 'win32') return 'windows';
  if (platform === 'darwin') return 'macos';
  if (platform === 'linux') return 'linux';
  return null;
}

function osUserName(): string {
  try {
    const name = os.userInfo().username;
    if (name) return name;
  } catch { /* no passwd entry */ }
  return process.env.USER || process.env.USERNAME || 'unknown';
}

/** Facts this device reports. Throws on an OS the cloud does not support. */
export function collectDeviceFacts(): DeviceFacts {
  const mapped = mapPlatform(process.platform);
  if (!mapped) throw new Error(`unsupported OS "${process.platform}": the cloud accepts windows, macos or linux devices`);
  return {
    hostname: (os.hostname() || 'unknown').slice(0, 255),
    osUser: osUserName().slice(0, 255),
    os: mapped,
    osVersion: (os.release() || 'unknown').slice(0, 128),
    arch: process.arch.slice(0, 64), // x64, arm64, ...
    homeDir: os.homedir(),
    agentVersion: serverVersion.slice(0, 64),
    llmProviders: [],
  };
}

/** The default member folder, resolved to an absolute path for this OS. */
export function defaultMemberFolder(): string {
  return path.join(os.homedir(), '.apra-fleet', 'default-member');
}

/** This install's stable id: generated once, then reused. */
export function getOrCreateInstallId(): string {
  try {
    const existing = fs.readFileSync(INSTALL_ID_PATH, 'utf-8').trim();
    if (INSTALL_ID_RE.test(existing)) return existing;
  } catch { /* not created yet */ }
  const id = crypto.randomUUID();
  fs.mkdirSync(FLEET_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(INSTALL_ID_PATH, id, { mode: 0o600 });
  return id;
}

/**
 * Writes the credential through a 0600 temp file and renames it into place,
 * so an existing file is never briefly readable by others. The file is then
 * restricted to the owner (chmod on POSIX, icacls on Windows). Throws when
 * the write or the restriction fails: a credential that cannot be protected
 * must not be left behind.
 */
export function writeDeviceCredentials(creds: DeviceCredentials, deps: OwnerOnlyDeps = {}): void {
  fs.mkdirSync(FLEET_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${HUB_CREDENTIALS_PATH}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(creds, null, 2), { mode: 0o600 });
    const tmpWhy = restrictToOwner(tmp, 'file', deps);
    if (tmpWhy) throw new Error(tmpWhy);
    fs.renameSync(tmp, HUB_CREDENTIALS_PATH);
    const why = restrictToOwner(HUB_CREDENTIALS_PATH, 'file', deps);
    if (why) {
      fs.rmSync(HUB_CREDENTIALS_PATH, { force: true });
      throw new Error(why);
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

let warnedUnreadableCredentials = false;

/** The stored device credentials, or null when this device has not joined. */
export function readDeviceCredentials(): DeviceCredentials | null {
  let parsed: Partial<DeviceCredentials> & { jwt?: string };
  try {
    parsed = JSON.parse(fs.readFileSync(HUB_CREDENTIALS_PATH, 'utf-8'));
  } catch (err: any) {
    if (err?.code !== 'ENOENT') warnUnreadableOnce();
    return null;
  }
  const fields = ['server', 'workspaceId', 'deviceId', 'installId', 'credential'] as const;
  if (!parsed || fields.some((f) => typeof parsed[f] !== 'string' || !parsed[f])) {
    // A credential file of the retired join flow is a known shape, not damage.
    if (!(parsed && typeof parsed.jwt === 'string')) warnUnreadableOnce();
    return null;
  }
  return parsed as DeviceCredentials;
}

function warnUnreadableOnce(): void {
  if (warnedUnreadableCredentials) return;
  warnedUnreadableCredentials = true;
  console.error(`cloud device credentials at ${HUB_CREDENTIALS_PATH} could not be read, so this device is treated as not joined. Run apra-fleet join with a new key.`);
}

/** Recovery when the cloud already knows this install or device. */
export const RECOVERY_HINT =
  'Delete the old device in the cloud console (or replace it, if it is not revoked), then run apra-fleet join with a new key.';

/** The `{error:{code,message}}` the cloud returns on 4xx; nulls when the body is not that shape. */
export async function readCloudError(response: Response): Promise<{ code: string | null; message: string | null; raw: string }> {
  const raw = await response.text().catch(() => '');
  try {
    const e = JSON.parse(raw)?.error;
    if (e && typeof e === 'object') {
      return {
        code: typeof e.code === 'string' ? e.code : null,
        message: typeof e.message === 'string' ? e.message : null,
        raw,
      };
    }
  } catch { /* not JSON */ }
  return { code: null, message: null, raw };
}

export interface HeartbeatDeps {
  fetch: typeof fetch;
  readCredentials(): DeviceCredentials | null;
  collectFacts(): DeviceFacts;
  log(msg: string): void;
  setInterval(fn: () => void, ms: number): { unref?(): void };
  clearInterval(handle: unknown): void;
}

export interface HeartbeatHandle {
  stop(): void;
  /** Sends one heartbeat now; resolves when it is done. */
  beat(): Promise<void>;
}

/**
 * Sends a heartbeat now and every HEARTBEAT_INTERVAL_MS while the server
 * runs. Credentials are re-read on every tick, so a join done while the
 * server runs takes effect within one interval, no restart needed. Facts go
 * only on the first beat per credential and when they change. Failures are
 * logged once per failure streak and never throw. A 401/403 means the
 * credential was revoked or replaced: heartbeats stop until a new join
 * stores a different credential.
 */
export function startDeviceHeartbeat(deps: HeartbeatDeps): HeartbeatHandle {
  let lastSentFacts: string | null = null;
  let lastCredential: string | null = null;
  let refusedCredential: string | null = null;
  let failing = false;
  let stopped = false;
  let inFlight = false;

  const timer = deps.setInterval(() => { void beat(); }, HEARTBEAT_INTERVAL_MS);
  timer.unref?.();

  function stop(): void {
    stopped = true;
    deps.clearInterval(timer);
  }

  function fail(msg: string): void {
    if (!failing) deps.log(`cloud heartbeat failing: ${msg} (retrying every ${HEARTBEAT_INTERVAL_MS / 1000}s)`);
    failing = true;
  }

  async function beat(): Promise<void> {
    if (stopped || inFlight) return;
    const creds = deps.readCredentials();
    if (!creds || creds.credential === refusedCredential) return;
    if (creds.credential !== lastCredential) {
      lastCredential = creds.credential;
      lastSentFacts = null;
      failing = false;
    }
    inFlight = true;
    try {
      let facts: DeviceFacts | undefined;
      try { facts = deps.collectFacts(); } catch { facts = undefined; }
      const factsJson = facts ? JSON.stringify(facts) : null;
      const sendFacts = factsJson !== null && factsJson !== lastSentFacts;
      const url = `${creds.server}/v1/ws/${encodeURIComponent(creds.workspaceId)}/device/heartbeat`;
      let response: Response;
      try {
        response = await deps.fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${creds.credential}` },
          body: JSON.stringify(sendFacts ? { facts } : {}),
          signal: AbortSignal.timeout(HEARTBEAT_TIMEOUT_MS),
        });
      } catch (err: any) {
        fail(err?.message ?? String(err));
        return;
      }
      if (response.status === 401 || response.status === 403) {
        refusedCredential = creds.credential;
        deps.log(`cloud heartbeat stopped: the device credential was refused (${response.status}), so it was revoked, deleted or replaced. ${RECOVERY_HINT}`);
        return;
      }
      if (!response.ok) {
        fail(`HTTP ${response.status}`);
        return;
      }
      if (sendFacts) lastSentFacts = factsJson;
      if (failing) deps.log('cloud heartbeat recovered');
      failing = false;
    } finally {
      inFlight = false;
    }
  }

  void beat();
  return { stop, beat };
}

export const realHeartbeatDeps = (log: (msg: string) => void): HeartbeatDeps => ({
  fetch: (...a) => globalThis.fetch(...a),
  readCredentials: readDeviceCredentials,
  collectFacts: collectDeviceFacts,
  log,
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
});
