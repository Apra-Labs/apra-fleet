/**
 * `apra-fleet join --key <key> [--server <url>]`: joins this device to a
 * cloud workspace with a single-use key copied from the dashboard, then
 * stores the device credential (never the key) in hub-credentials.json.
 * The running apra-fleet server heartbeats with it (services/cloud-device.ts).
 */
import fs from 'node:fs';
import {
  DEFAULT_CLOUD_SERVER,
  HUB_CREDENTIALS_PATH,
  collectDeviceFacts,
  defaultMemberFolder,
  getOrCreateInstallId,
  writeDeviceCredentials,
} from '../services/cloud-device.js';

export { HUB_CREDENTIALS_PATH };

/** Credential shape of an older, retired join flow; read only by legacy readers. */
export interface HubCredentials {
  hubUrl: string;
  machineId: string;
  workspaceId: string;
  jwt: string;
}

export interface JoinDeps {
  fetch: typeof fetch;
}

const realDeps: JoinDeps = { fetch: (...a) => globalThis.fetch(...a) };

const USAGE = 'Usage: apra-fleet join --key <key> [--server <url>]';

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
  if (!/^https?:\/\/[^\s/]+/.test(server)) return `--server must be an http(s) URL, got "${server}"`;
  return { key: key.trim(), server };
}

function fail(msg: string): void {
  console.error(msg);
  process.exitCode = 1;
}

export async function runJoin(args: string[], deps: JoinDeps = realDeps): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`${USAGE}\n\nJoins this device to a fleet workspace with a single-use key from the dashboard.`);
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
  if (response.status === 409) {
    return fail('Join failed: this install is already joined to a workspace. Remove or replace the device in the dashboard, then join again with a new key.');
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    return fail(`Join failed (${response.status}): ${text.slice(0, 500) || response.statusText}`);
  }

  const result = await response.json().catch(() => null) as
    { workspaceId?: string; device?: { id?: string; name?: string }; credential?: string } | null;
  if (!result?.workspaceId || !result.device?.id || !result.credential) {
    return fail('Join failed: the server response is missing workspaceId, device or credential.');
  }

  try { fs.mkdirSync(memberFolder, { recursive: true }); } catch { /* best-effort */ }
  writeDeviceCredentials({
    server,
    workspaceId: result.workspaceId,
    deviceId: result.device.id,
    installId,
    credential: result.credential,
  });

  console.log(`Joined workspace ${result.workspaceId} as device ${result.device.name ?? result.device.id}`);
  console.log('A running apra-fleet server keeps this device connected (heartbeat every 2 minutes).');
}
