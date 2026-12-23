import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Whole-process check that the cloud device code leaves a device that never
// joined a cloud workspace alone: the built server (dist/index.js) is started
// in a fresh temp profile with every outbound request API recorded (see
// tests/helpers/network-recorder-preload.mjs), then stopped through /shutdown.
//  - Network: every recorded call must be in NETWORK_ALLOWLIST. The only entry
//    is the release update check every server already makes at startup.
//  - Files: every file under the temp profile must match FILE_ALLOWLIST, the
//    files a non-cloud server writes. A new file (install-id, cloud state,
//    git-secret-names.json, ...) fails the test until it is reviewed here.

const DIST_INDEX = path.resolve(__dirname, '..', 'dist', 'index.js');
const PRELOAD = pathToFileURL(path.resolve(__dirname, 'helpers', 'network-recorder-preload.mjs')).href;

const NETWORK_ALLOWLIST: { kind: string; target: RegExp }[] = [
  // src/services/update-check.ts: the release check, independent of the cloud.
  { kind: 'fetch', target: /^https:\/\/api\.github\.com\/repos\/Apra-Labs\/apra-fleet\/releases\/latest$/ },
];

// New files (relative to the temp root, '/'-separated) a non-cloud server
// writes on main. fleet.key is created before the start, as on an existing install.
const FILE_ALLOWLIST: RegExp[] = [
  /^home\/\.apra-fleet\/data\/logs\/fleet-\d+\.log$/,
  /^home\/\.apra-fleet\/data\/member-access\.key$/,
  /^home\/\.apra-fleet\/data\/registry\.json$/,
  /^home\/\.apra-fleet\/data\/server\.json$/,
  // Startup lock, held only until server.json is written.
  /^home\/\.apra-fleet\/data\/server\.lock$/,
  // POSIX: the out-of-band auth socket (a named pipe on Windows, not a file).
  /^home\/\.apra-fleet\/data\/auth\.sock$/,
];

function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(path.relative(root, p).split(path.sep).join('/'));
    }
  };
  walk(root);
  return out.sort();
}

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

async function waitFor(cond: () => boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function postShutdown(port: number, key: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: '/shutdown', method: 'POST', headers: { Authorization: `Bearer ${key}` } },
      (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on('error', reject);
    req.end();
  });
}

describe('a server on a device that never joined a cloud workspace', () => {
  let root: string;
  let child: ChildProcess | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-non-joined-'));
  });

  afterEach(async () => {
    if (child && child.exitCode === null) {
      child.kill('SIGKILL');
      await new Promise((r) => child!.once('exit', r));
    }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('makes no network request and writes no file beyond the non-cloud allowlists', async () => {
    expect(fs.existsSync(DIST_INDEX), 'dist/ missing -- run npm run build first').toBe(true);
    const home = path.join(root, 'home');
    const dataDir = path.join(home, '.apra-fleet', 'data');
    const appData = path.join(root, 'appdata');
    const localAppData = path.join(root, 'localappdata');
    for (const d of [home, appData, localAppData]) fs.mkdirSync(d, { recursive: true });
    // The admin key an existing install already has; /shutdown is authenticated with it.
    const key = 'ab'.repeat(32);
    fs.mkdirSync(path.join(home, '.apra-fleet'), { recursive: true });
    fs.writeFileSync(path.join(home, '.apra-fleet', 'fleet.key'), key, { mode: 0o600 });
    const before = new Set(listFiles(root));
    // Outside the snapshot root, so the recording never counts as a written file.
    const netLog = path.join(os.tmpdir(), `fleet-non-joined-net-${process.pid}-${Date.now()}.jsonl`);
    fs.writeFileSync(netLog, '');
    const port = await freePort();

    const env: NodeJS.ProcessEnv = { ...process.env };
    // Not a service-manager launch, whatever runs the tests.
    delete env.APRA_FLEET_SERVICE;
    delete env.INVOCATION_ID;
    delete env.XPC_SERVICE_NAME;
    Object.assign(env, {
      HOME: home,
      USERPROFILE: home,
      APPDATA: appData,
      LOCALAPPDATA: localAppData,
      APRA_FLEET_DATA_DIR: dataDir,
      APRA_FLEET_PORT: String(port),
      APRA_TEST_NET_LOG: netLog,
    });

    child = spawn(process.execPath, ['--import', PRELOAD, DIST_INDEX, 'run'], {
      env, stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true,
    });
    let stderr = '';
    child.stderr!.on('data', (d) => { stderr += d; });
    const exited = new Promise<number | null>((r) => child!.once('exit', (code) => r(code)));

    try {
      await waitFor(() => /started transport=http/.test(stderr) || child!.exitCode !== null, 30_000, 'server start');
      expect(child.exitCode, stderr).toBeNull();
      // The heartbeat's first beat and the sync guard run right after the
      // startup line; give them time to act if they were going to.
      await new Promise((r) => setTimeout(r, 1500));
      const running = listFiles(root);

      expect(await postShutdown(port, key)).toBe(200);
      await Promise.race([exited, new Promise((r) => setTimeout(r, 15_000))]);
      const stopped = listFiles(root);

      const files = [...new Set([...running, ...stopped])].filter((f) => !before.has(f)).sort();
      const unexpectedFiles = files.filter((f) => !FILE_ALLOWLIST.some((re) => re.test(f)));
      expect(unexpectedFiles, `files: ${files.join(', ')}`).toEqual([]);

      const calls = fs.readFileSync(netLog, 'utf8').split('\n').filter(Boolean)
        .map((l) => JSON.parse(l) as { kind: string; target: string });
      expect(calls.some((c) => c.kind === 'preload'), 'the network recorder was not loaded').toBe(true);
      const unexpectedCalls = calls.filter((c) => c.kind !== 'preload' && !NETWORK_ALLOWLIST.some((a) => a.kind === c.kind && a.target.test(c.target)));
      expect(unexpectedCalls).toEqual([]);

      expect(stderr).not.toMatch(/cloud/i);
    } finally {
      try { fs.rmSync(netLog, { force: true }); } catch { /* ignore */ }
    }
  }, 60_000);
});
