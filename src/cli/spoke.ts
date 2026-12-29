/**
 * NOT CONNECTED TO ANY COMMAND: kept as a reference. It carries out the
 * commands it receives without checking a signature, so it must not be
 * connected as it is. tests/cli-help.test.ts fails when src imports it.
 *
 * Spoke mode (apra-fleet-jfn): runs this machine as an outbound
 * hub-connected spoke, composing the pieces built across
 * apra-fleet-us9.6/us9.7/us9.12 into one running process:
 *  - hub-client.ts: the outbound SSE connection, presence, heartbeat.
 *  - relay-executor.ts: FULFILLS execute_command.request envelopes
 *    addressed to a member THIS machine hosts (found via
 *    getAgentForMember, matching registry.json entries by relayMemberId).
 *  - relay-request.ts's PendingRelayRequests: lets this machine ORIGINATE
 *    a relayed request (via RelayStrategy, see relay-context.ts) and
 *    resolve the correlated result delivered back over its own stream.
 *
 * Reads hub-credentials.json in the shape of a retired join flow
 * (hubUrl + jwt); credentials from `apra-fleet join --key` do not apply.
 *
 * `originMemberId` (which hub member this machine acts AS when
 * ORIGINATING a relayed request) is deliberately an explicit required
 * input here, not inferred: a machine can host multiple members, and
 * which one "owns" an outbound relay call is a real, not-yet-designed
 * product question (which local Agent initiated the action?) -- see
 * apra-fleet-jfn's notes. This keeps the gap honest rather than guessing.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { HUB_CREDENTIALS_PATH, type HubCredentials } from '../services/cloud-joined.js';
import { createHubClient, type HubClientDeps, type HubClientHandle, type MemberSnapshotEntry, type InboundRelayEnvelope } from '../services/hub-client.js';
import { createRelayExecutor, type RelayExecutorDeps } from '../services/relay-executor.js';
import { PendingRelayRequests, composeEnvelopeHandler, type RelayRequestDeps } from '../services/relay-request.js';
import { createFileTransferReceiver, type FileTransferReceiverDeps } from '../services/file-transfer-relay.js';
import { setRelayContext } from '../services/relay-context.js';
import { getAllAgents } from '../services/registry.js';
import { FLEET_DIR } from '../paths.js';
import type { Agent } from '../types.js';

export interface SpokeDeps {
  fetch: typeof fetch;
  hostname(): string;
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  random(): number;
  readCredentials(): HubCredentials | null;
  getAgentForMember(memberId: string): Agent | null;
  getMemberSnapshot(): MemberSnapshotEntry[];
  onLog(message: string): void;
  /** Persists an incoming relayed file transfer (apra-fleet-us9.12).
   *  Default sandboxes every write under FLEET_DIR/received-files,
   *  rejecting any destPath that would escape it (the sender's chunk
   *  payload controls destPath, so this is the untrusted-input boundary,
   *  not file-transfer-relay.ts's job -- see its own docstring). */
  writeFile(destPath: string, data: Buffer): Promise<void>;
}

export const RECEIVED_FILES_DIR = path.join(FLEET_DIR, 'received-files');

export function sandboxedWriteFile(destPath: string, data: Buffer): void {
  // Reject an absolute destPath outright: path.resolve(root, './' + destPath)
  // below does NOT reliably neutralize one on every platform -- on Windows,
  // a drive-letter path (e.g. "C:\Users\...") embedded after a "./" prefix
  // is treated as a literal relative segment rather than recognized as
  // absolute, so it would silently fail with a confusing ENOENT instead of
  // being rejected. Check isAbsolute() explicitly first, on both the raw
  // destPath and (POSIX-style callers on any platform) a leading slash.
  if (path.isAbsolute(destPath) || destPath.startsWith('/') || destPath.startsWith('\\')) {
    throw new Error(`Refusing to write outside the received-files sandbox: ${destPath}`);
  }
  fs.mkdirSync(RECEIVED_FILES_DIR, { recursive: true, mode: 0o700 });
  const root = path.resolve(RECEIVED_FILES_DIR);
  const resolved = path.resolve(root, destPath);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`Refusing to write outside the received-files sandbox: ${destPath}`);
  }

  const destDir = path.dirname(resolved);
  fs.mkdirSync(destDir, { recursive: true });

  // apra-fleet-36x: the lexical check above cannot catch a PRE-PLANTED
  // symlink somewhere inside the sandbox pointing outside it -- destPath
  // is entirely sender-controlled untrusted input, so re-validate against
  // the REAL (symlink-resolved) path of the containing directory before
  // writing. This does not defend against this write API planting its own
  // symlink (it never creates one), only against one already present.
  const realRoot = fs.realpathSync(root);
  const realDestDir = fs.realpathSync(destDir);
  if (realDestDir !== realRoot && !realDestDir.startsWith(realRoot + path.sep)) {
    throw new Error(`Refusing to write outside the received-files sandbox (symlink escape detected): ${destPath}`);
  }
  // Also refuse if the destination FILE itself already exists as a
  // symlink -- writeFileSync follows symlinks by default, which would
  // silently write through a pre-planted link even if its containing
  // directory is legitimately inside the sandbox.
  if (fs.existsSync(resolved) && fs.lstatSync(resolved).isSymbolicLink()) {
    throw new Error(`Refusing to write outside the received-files sandbox (symlink escape detected): ${destPath}`);
  }

  fs.writeFileSync(resolved, data, { mode: 0o600 });
}

const realDeps: SpokeDeps = {
  fetch: (...a) => globalThis.fetch(...a),
  hostname: () => os.hostname(),
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as any),
  random: () => Math.random(),
  readCredentials(): HubCredentials | null {
    if (!fs.existsSync(HUB_CREDENTIALS_PATH)) return null;
    try {
      const creds = JSON.parse(fs.readFileSync(HUB_CREDENTIALS_PATH, 'utf-8')) as HubCredentials;
      return typeof creds?.hubUrl === 'string' && typeof creds.jwt === 'string' ? creds : null;
    } catch {
      return null;
    }
  },
  getAgentForMember(memberId: string): Agent | null {
    return getAllAgents().find((a) => a.agentType === 'relay' && a.relayMemberId === memberId)
      ?? getAllAgents().find((a) => a.relayMemberId === memberId)
      ?? null;
  },
  getMemberSnapshot(): MemberSnapshotEntry[] {
    return getAllAgents()
      .filter((a) => a.relayMemberId)
      .map((a) => ({ memberId: a.relayMemberId!, status: 'online' }));
  },
  onLog: (msg) => process.stderr.write(`[spoke] ${msg}\n`),
  writeFile: async (destPath, data) => sandboxedWriteFile(destPath, data),
};

export interface SpokeHandle {
  hubClient: HubClientHandle;
  stop(): void;
}

/**
 * Starts the spoke process. `originMemberId` identifies which hub member
 * this machine acts as when ORIGINATING a relayed request (see module
 * docstring). Returns null (and logs/exits) if no hub credentials exist.
 */
export function runSpoke(originMemberId: string, deps: SpokeDeps = realDeps): SpokeHandle | null {
  const credentials = deps.readCredentials();
  if (!credentials) {
    deps.onLog('No hub credentials found (hub-credentials.json with hubUrl and jwt).');
    return null;
  }

  const registry = new PendingRelayRequests();
  const relayRequestDeps: RelayRequestDeps = {
    workspaceId: credentials.workspaceId,
    originMemberId,
    now: deps.now,
    submitEnvelope: async (envelope) => {
      const res = await deps.fetch(`${credentials.hubUrl}/ws/${credentials.workspaceId}/envelopes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credentials.jwt}` },
        body: JSON.stringify(envelope),
      });
      return { ok: res.ok, status: res.status };
    },
  };
  setRelayContext({ deps: relayRequestDeps, registry });

  const executorDeps: RelayExecutorDeps = {
    workspaceId: credentials.workspaceId,
    machineId: credentials.machineId,
    getAgentForMember: deps.getAgentForMember,
    submitEnvelope: async (envelope) => {
      await deps.fetch(`${credentials.hubUrl}/ws/${credentials.workspaceId}/envelopes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credentials.jwt}` },
        body: JSON.stringify(envelope),
      });
    },
    now: deps.now,
    generateEnvelopeId: () => crypto.randomUUID(),
  };
  const commandFulfiller = createRelayExecutor(executorDeps);

  const fileTransferDeps: FileTransferReceiverDeps = {
    workspaceId: credentials.workspaceId,
    originMemberId,
    submitEnvelope: async (envelope) => {
      const res = await deps.fetch(`${credentials.hubUrl}/ws/${credentials.workspaceId}/envelopes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credentials.jwt}` },
        body: JSON.stringify(envelope),
      });
      return { ok: res.ok, status: res.status };
    },
    now: deps.now,
    generateEnvelopeId: () => crypto.randomUUID(),
    writeFile: deps.writeFile,
  };
  const fileTransferFulfiller = createFileTransferReceiver(fileTransferDeps);

  // Both fulfillers are documented no-ops for kinds they don't own
  // (execute_command.request / file_transfer.chunk respectively), so
  // running both unconditionally is safe -- a spoke fulfills both request
  // families over the same single hub-client connection.
  const combinedFulfiller = async (envelope: InboundRelayEnvelope): Promise<void> => {
    await commandFulfiller(envelope);
    await fileTransferFulfiller(envelope);
  };
  const onEnvelope = composeEnvelopeHandler(registry, combinedFulfiller);

  const hubClientDeps: HubClientDeps = {
    fetch: deps.fetch,
    now: deps.now,
    setTimeout: deps.setTimeout,
    clearTimeout: deps.clearTimeout,
    random: deps.random,
    hubUrl: credentials.hubUrl,
    machineId: credentials.machineId,
    workspaceId: credentials.workspaceId,
    jwt: credentials.jwt,
    getMemberSnapshot: deps.getMemberSnapshot,
    onEnvelope,
    onLog: deps.onLog,
  };
  const hubClient = createHubClient(hubClientDeps);

  return {
    hubClient,
    stop(): void {
      hubClient.stop();
      registry.cancelAll('spoke stopped');
      setRelayContext(null);
    },
  };
}

export async function runSpokeCli(args: string[], deps: SpokeDeps = realDeps): Promise<void> {
  const originMemberId = args[0];
  if (!originMemberId) {
    console.error('Usage: apra-fleet spoke <origin-member-id>');
    console.error('  <origin-member-id>: the hub member this machine acts as when originating relayed requests.');
    process.exitCode = 1;
    return;
  }
  const handle = runSpoke(originMemberId, deps);
  if (!handle) {
    process.exitCode = 1;
    return;
  }
  console.log('Spoke mode running. Press Ctrl+C to stop.');
  process.on('SIGINT', () => { handle.stop(); process.exit(0); });
  process.on('SIGTERM', () => { handle.stop(); process.exit(0); });
}
