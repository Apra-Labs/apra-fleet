/**
 * `apra-fleet join --key <key> [--server <url>]`: joins this device to a
 * cloud workspace with a single-use key copied from the dashboard, then
 * stores the device credential (never the key) in hub-credentials.json.
 * The running apra-fleet server heartbeats with it (services/cloud-device.ts).
 * It also switches the sync on (cloud.deviceSync in config.json), unless that
 * says false: then the owner of this computer switched it off, and it stays off.
 */
import fs from 'node:fs';
import path from 'node:path';
import { FLEET_DIR } from '../paths.js';
import { getAllAgents, updateAgent } from '../services/registry.js';
import { cloudDeviceSyncSwitchOn, readDeviceSyncSwitch, refreshCloudConfig } from '../services/user-config.js';
import { writeCloudMemberSettings } from '../services/cloud-member-settings.js';
import { readServerInfoPid } from '../services/singleton.js';
import { isPidAlive } from '../utils/process-utils.js';
import {
  DEFAULT_CLOUD_SERVER,
  HUB_CREDENTIALS_PATH,
  RECOVERY_HINT,
  collectDeviceFacts,
  defaultMemberFolder,
  getOrCreateInstallId,
  readCloudError,
  realHeartbeatDeps,
  sendHeartbeatOnce,
  writeDeviceCredentials,
} from '../services/cloud-device.js';

export { HUB_CREDENTIALS_PATH };
export type { HubCredentials } from '../services/cloud-joined.js';

export interface JoinDeps {
  fetch: typeof fetch;
}

const realDeps: JoinDeps = { fetch: (...a) => globalThis.fetch(...a) };

const CONFIG_FILE = path.join(FLEET_DIR, 'config.json');
const USAGE = 'Usage: apra-fleet join --key <key> [--server <url>]';

// Cloud device key: 20 chars from its unambiguous alphabet (no 0, 1, I, L, O).
const NEW_KEY_FORMAT = /^[2-9ABCDEFGHJKMNPQRSTUVWXYZ]{20}$/;

export interface JoinArgs {
  key: string;
  server: string;
}

/** Parses join args. Returns an error string on bad input. */
export function parseJoinArgs(args: string[]): JoinArgs | string {
  let key: string | undefined;
  let server = DEFAULT_CLOUD_SERVER;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--key' || a === '--server') {
      const v = args[i + 1];
      if (!v || v.startsWith('--')) return `${a} needs a value`;
      if (a === '--key') key = v; else server = v;
      i++;
    } else if (a.startsWith('--')) {
      return `unknown option ${a}`;
    } else if (key === undefined) {
      key = a;
    } else {
      return `unexpected argument ${a}`;
    }
  }
  if (!key) return 'a join key is required';
  server = server.replace(/\/+$/, '');
  let url: URL;
  try {
    url = new URL(server);
  } catch {
    return `--server must be an https URL, got "${server}"`;
  }
  const localHost = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && localHost)) {
    return `--server must be an https URL (http is allowed only for localhost, 127.0.0.1 and [::1]), got "${server}"`;
  }
  if (url.username || url.password || url.search || url.hash || /[?#]/.test(server)) {
    return `--server must not contain credentials, a query or a fragment, got "${server}"`;
  }
  // Hand-grouped new-format keys ("ABCD-EFGH ...") are ungrouped; anything else
  // (e.g. a legacy fjt_ key that legitimately contains '-') is only trimmed.
  // The cloud uppercases keys, so a lowercase grouped key is accepted too.
  const ungrouped = key.replace(/[\s-]+/g, '').toUpperCase();
  return { key: NEW_KEY_FORMAT.test(ungrouped) ? ungrouped : key.trim(), server };
}

function fail(msg: string): void {
  console.error(msg);
  process.exitCode = 1;
}

/** Switches the sync on where nobody decided against it. `why`: it could not be done. Never throws. */
export function switchSyncOn(): { state: 'on' | 'off' } | { state: 'failed'; why: string } {
  let out: ReturnType<typeof switchSyncOn>;
  const now = readDeviceSyncSwitch();
  if (now === 'off') out = { state: 'off' };
  else if (now === 'unclear') out = { state: 'failed', why: 'config.json cannot be read, is not valid JSON, or its cloud.deviceSync is neither true nor false' };
  else {
    try {
      if (now === 'absent') writeCloudMemberSettings({ deviceSync: true });
      out = { state: 'on' };
    } catch (err: any) { out = { state: 'failed', why: err?.message ?? String(err) }; }
  }
  // The facts of the join request were collected with the config from before.
  refreshCloudConfig();
  return out;
}

/** What the join did and what it means, in plain words. */
export function joinText(sync: ReturnType<typeof switchSyncOn>, serverRuns: boolean): string {
  if (sync.state === 'off') {
    return 'Sync with the workspace is OFF: it was switched off on this computer, and join leaves that as it is.\n'
      + (serverRuns ? 'Facts about this computer are sent. If the server that runs now had the sync on, it uploads nothing more, but it\n'
        + 'gets the secrets of this workspace, and carries out sprint and member orders and reports on them, until: apra-fleet restart\n' : 'Only facts about this computer are sent.\n')
      + 'To switch it on: apra-fleet cloud sync on';
  }
  if (sync.state === 'failed') {
    return `Joined, but the sync with the workspace is NOT on: ${sync.why}\n`
      + `Repair ${CONFIG_FILE}, then run: apra-fleet cloud sync on`;
  }
  return [
    'Sync with the workspace is on.',
    serverRuns ? 'The running apra-fleet server starts it within about 2 minutes. No restart is needed, and sprints that run go on.'
      : 'It starts with the apra-fleet server: apra-fleet start',
    'Comes down: the secrets shared with this computer, and sprint orders from the console. If a secret of',
    '            the same name is stored here too, the newer value is used.',
    'Goes up:    facts about this computer. For a project supervised from here also its backlog and the state,',
    '            cost and results of its sprints, with member names, also while the workspace is locked.',
    'While the workspace is unlocked, your stored secrets, your members and their repository',
    'addresses go up too. Uploaded secrets then live in the workspace: the local copy of each is removed once',
    'the workspace has it. While the workspace is locked, all of these stay on this computer.',
    'If the sync cannot start when the server starts, no secret can be used here until it works or is off.',
    'Switch off: apra-fleet cloud sync off, then apra-fleet restart. Secrets that moved do not come back.',
  ].join('\n');
}

export async function runJoin(args: string[], deps: JoinDeps = realDeps): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`${USAGE}\n\nJoins this device to a fleet workspace with a single-use key from the dashboard,\nand switches the sync with it on (see: apra-fleet cloud --help).`);
    return;
  }
  const parsed = parseJoinArgs(args);
  if (typeof parsed === 'string') return fail(`${parsed}\n${USAGE}`);
  const { key, server } = parsed;

  let facts;
  try {
    facts = collectDeviceFacts();
  } catch (err: any) {
    return fail(`Join failed: ${err.message}`);
  }
  const installId = getOrCreateInstallId();
  const memberFolder = defaultMemberFolder();

  let response: Response;
  try {
    response = await deps.fetch(`${server}/v1/devices/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ joinToken: key, installId, facts, defaultMemberFolder: memberFolder }),
    });
  } catch (err: any) {
    return fail(`Could not reach ${server}: ${err?.message ?? err}`);
  }

  if (response.status === 401) {
    return fail('Join failed: the key was not accepted (it is wrong, already used, or expired). Create a new key in the dashboard and run join again.');
  }
  if (!response.ok) {
    const { code, message, raw } = await readCloudError(response);
    if (code === 'install_in_use') {
      return fail(`Join failed: this install is already joined to a workspace (${code}). ${RECOVERY_HINT}`);
    }
    if (code) return fail(`Join failed (${response.status} ${code}): ${message ?? 'no message'}`);
    return fail(`Join failed (${response.status}): ${raw.slice(0, 500) || response.statusText}`);
  }

  const result = await response.json().catch(() => null) as
    { workspaceId?: string; device?: { id?: string; name?: string }; credential?: string; defaultMember?: { id?: unknown }; commandKeys?: unknown } | null;
  if (!result?.workspaceId || !result.device?.id || !result.credential) {
    return fail('Join failed: the server response is missing workspaceId, device or credential.');
  }

  try { fs.mkdirSync(memberFolder, { recursive: true }); } catch { /* best-effort */ }
  try {
    writeDeviceCredentials({
      server,
      workspaceId: result.workspaceId,
      deviceId: result.device.id,
      installId,
      credential: result.credential,
    });
  } catch (err: any) {
    return fail(
      `Join succeeded in the cloud but the credential could not be stored at ${HUB_CREDENTIALS_PATH}: ${err?.message ?? err}\n` +
      'The key is spent. In the cloud console, replace the device (or delete it and create a new one), then run apra-fleet join with a new key.');
  }

  console.log(`Joined workspace ${result.workspaceId} as device ${result.device.name ?? result.device.id}`);
  const sync = switchSyncOn();
  // This data dir's server, by its record and process only: nothing is asked or changed.
  const pid = readServerInfoPid();
  const serverRuns = pid !== undefined && isPidAlive(pid);
  // The command-signing keys of the join reply are the trust anchor for
  // signed cloud commands (pinned only with cloud.deviceSync on). Never fails the join.
  try {
    const { captureCommandKeys } = await import('../services/cloud-command-state.js');
    captureCommandKeys('join', result.commandKeys, { workspaceId: result.workspaceId, deviceId: result.device.id }, { log: (msg) => console.error(msg) });
  } catch (err: any) {
    console.error(`The cloud command keys could not be stored (${err?.code ?? 'error'}); signed cloud commands are refused until the next bootstrap stores them.`);
  }
  // The cloud's default member is the local member in the default member
  // folder: its cloud id goes on that member's record now. Never fails the join.
  // With cloud.deviceSync off the member registry is not touched: the sync
  // links the member to the cloud's default member by its work folder once
  // the switch is on. A running server does the same at its first sync: two
  // processes that write the registry could lose each other's change.
  const dm = result.defaultMember?.id;
  if (typeof dm === 'string' && dm && !serverRuns && cloudDeviceSyncSwitchOn()) {
    try {
      const { linkJoinedDefaultMember } = await import('../services/cloud-device-upload.js');
      linkJoinedDefaultMember(dm, result.device.id, memberFolder, {
        listAgents: getAllAgents,
        linkMember: (id, link) => { updateAgent(id, { cloudMember: link }); },
        log: (msg) => console.log(msg),
        warn: (msg) => console.error(msg),
      });
    } catch (err: any) {
      console.error(`The workspace's default member was not linked (${err?.code ?? 'error'}); the server links it by folder at its next sync.`);
    }
  }
  // First heartbeat now, so providers and health show at once
  // instead of after the running server's next tick. Never fails the join.
  await sendHeartbeatOnce({
    ...realHeartbeatDeps(() => {}),
    fetch: deps.fetch,
    log: (msg) => console.error(msg),
    // The device is online either way; the basic-body fallback is not a problem to show.
    logInfo: () => {},
    timeoutMs: 10_000,
    // Busy or idle is known by the running server only, not by this command.
    collectMemberStatus: undefined,
  });
  console.log(joinText(sync, serverRuns));
  console.log('A running apra-fleet server keeps this device connected (heartbeat every 2 minutes).');
}
