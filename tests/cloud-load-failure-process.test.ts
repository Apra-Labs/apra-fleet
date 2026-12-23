import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// Whole-process check that a cloud module that fails to load costs a device
// that never joined nothing. The cloud modules of the built server are broken
// (tests/helpers/break-modules-preload.mjs), then the HTTP server, with a real
// MCP session, and the stdio server must both list every non-cloud tool and
// run list_members and the credential store tools. By default all of them are
// broken at once, plus cloud_control alone; APRA_TEST_BREAK_EACH=1 also breaks
// each one alone (about 20 s). tests/cloud-import-graph.test.ts covers the
// import paths behind this for every module.

const DIST = path.resolve(__dirname, '..', 'dist');
const DIST_INDEX = path.join(DIST, 'index.js');
const PRELOAD = pathToFileURL(path.resolve(__dirname, 'helpers', 'break-modules-preload.mjs')).href;

/** Hold no cloud code: non-cloud modules import them (tests/cloud-import-graph.test.ts). */
const CLOUD_FREE = new Set(['cloud-joined.js', 'cloud-secret-gate.js', 'cloud-startup.js']);
const CLOUD_TOOL = 'tools/cloud-control.js';
const CLOUD_MODULES = [
  ...(fs.existsSync(path.join(DIST, 'services'))
    ? fs.readdirSync(path.join(DIST, 'services')).filter((f) => /^cloud-.*\.js$/.test(f) && !CLOUD_FREE.has(f)).map((f) => `services/${f}`)
    : []),
  CLOUD_TOOL,
];

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) { try { fs.rmSync(r, { recursive: true, force: true }); } catch { /* ignore */ } }
});

function profile(broken: string[]): { env: Record<string, string>; reached: () => string[] } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-broken-module-'));
  roots.push(root);
  const home = path.join(root, 'home');
  for (const d of [home, path.join(root, 'appdata'), path.join(root, 'localappdata')]) fs.mkdirSync(d, { recursive: true });
  const log = path.join(root, 'broken.log');
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  delete env.APRA_FLEET_SERVICE;
  delete env.INVOCATION_ID;
  delete env.XPC_SERVICE_NAME;
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(root, 'appdata'),
    LOCALAPPDATA: path.join(root, 'localappdata'),
    APRA_FLEET_DATA_DIR: path.join(home, '.apra-fleet', 'data'),
    // The CLI then never reaches a running server's auth pipe (Windows).
    NODE_ENV: 'test',
    APRA_TEST_BREAK_MODULES: broken.join(','),
    APRA_TEST_BREAK_LOG: log,
  });
  return { env, reached: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []) };
}

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

function cliSetSecret(env: Record<string, string>, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const c = execFile(process.execPath, ['--import', PRELOAD, DIST_INDEX, 'secret', '--set', name, '-y'], { env, windowsHide: true },
      (err, _out, stderr) => (err ? reject(new Error(`secret --set failed: ${stderr}`)) : resolve()));
    c.stdin!.end('fake-value\n');
  });
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
  const r = await client.callTool({ name, arguments: args });
  return { text: (r.content as { text?: string }[]).map((c) => c.text ?? '').join('\n'), isError: r.isError === true };
}

/** The session check both transports share. Returns the tool names. */
async function exercise(client: Client, env: Record<string, string>): Promise<string[]> {
  const tools = (await client.listTools()).tools.map((t) => t.name);
  const members = await call(client, 'list_members', { format: 'json' });
  expect(members.isError, members.text).toBe(false);
  expect(members.text).toContain('"total":0');

  await cliSetSecret(env, 'PROBE_KEY');
  expect((await call(client, 'credential_store_list')).text).toContain('PROBE_KEY');
  // The set tool answers from the store. Its value entry needs a person, so
  // this call is one it refuses before asking.
  const set = await call(client, 'credential_store_set', { name: 'PROBE_KEY', prompt: 'value', persist: false });
  expect(set.isError).toBe(true);
  expect(set.text).toContain("'PROBE_KEY'");
  const del = await call(client, 'credential_store_delete', { name: 'PROBE_KEY' });
  expect(del.isError, del.text).toBe(false);
  expect((await call(client, 'credential_store_list')).text).not.toContain('PROBE_KEY');
  return tools.sort();
}

async function probeStdio(broken: string[]): Promise<{ tools: string[]; stderr: string; reached: string[] }> {
  const { env, reached } = profile(broken);
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, DIST_INDEX, 'run', '--transport', 'stdio'], env, stderr: 'pipe' });
  let stderr = '';
  transport.stderr!.on('data', (d) => { stderr += d; });
  const client = new Client({ name: 'load-failure', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    return { tools: await exercise(client, env), stderr, reached: reached() };
  } catch (err) {
    throw new Error(`stdio, broken ${broken.join(', ')}: ${(err as Error).message}\n${stderr}`);
  } finally {
    await client.close().catch(() => {});
  }
}

async function probeHttp(broken: string[]): Promise<{ tools: string[]; stderr: string; reached: string[] }> {
  const { env, reached } = profile(broken);
  const port = await freePort();
  const child: ChildProcess = spawn(process.execPath, ['--import', PRELOAD, DIST_INDEX, 'run'], {
    env: { ...env, APRA_FLEET_PORT: String(port) }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
  });
  let stderr = '';
  child.stderr!.on('data', (d) => { stderr += d; });
  const client = new Client({ name: 'load-failure', version: '1.0.0' }, { capabilities: {} });
  try {
    const deadline = Date.now() + 30_000;
    while (!/started transport=http/.test(stderr)) {
      if (child.exitCode !== null || Date.now() > deadline) throw new Error('the server did not start');
      await new Promise((r) => setTimeout(r, 50));
    }
    // The access secret this throwaway server wrote in its own temp data dir.
    const secret = fs.readFileSync(path.join(env.APRA_FLEET_DATA_DIR, 'member-access.key'), 'utf8').trim();
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { 'X-Apra-Fleet-Member-Secret': secret } } }));
    return { tools: await exercise(client, env), stderr, reached: reached() };
  } catch (err) {
    throw new Error(`http, broken ${broken.join(', ')}: ${(err as Error).message}\n${stderr}`);
  } finally {
    await client.close().catch(() => {});
    if (child.exitCode === null) {
      child.kill('SIGKILL');
      await new Promise((r) => child.once('exit', r));
    }
  }
}

describe('a never-joined device with a cloud module that fails to load', () => {
  it('HTTP and stdio servers keep every non-cloud tool, list_members and the credential store', async () => {
    expect(fs.existsSync(DIST_INDEX), 'dist/ missing -- run npm run build first').toBe(true);
    expect(CLOUD_MODULES.length).toBeGreaterThan(10);
    const intact = await probeStdio([]);
    expect(intact.tools).toContain('cloud_control');
    expect(intact.tools.length).toBeGreaterThan(50);
    const nonCloud = intact.tools.filter((t) => t !== 'cloud_control');

    const alone = process.env.APRA_TEST_BREAK_EACH === '1' ? CLOUD_MODULES : [CLOUD_TOOL];
    const queue = [CLOUD_MODULES, ...alone.map((m) => [m])];
    const everReached = new Set<string>();
    const work = async () => {
      for (let broken = queue.shift(); broken; broken = queue.shift()) {
        for (const probe of [probeHttp, probeStdio]) {
          const r = await probe(broken);
          const what = `${probe.name}, broken ${broken.join(', ')}`;
          expect(r.tools, what).toEqual(broken.includes(CLOUD_TOOL) ? nonCloud : intact.tools);
          expect(r.stderr, what).not.toMatch(/cloud|simulated load failure/i);
          for (const m of r.reached) everReached.add(m);
        }
      }
    };
    await Promise.all(Array.from({ length: alone.length > 1 ? 4 : 2 }, work));
    // The breaker works: the server did try to load these.
    for (const m of ['services/cloud-secret-sync.js', 'services/cloud-device.js', 'services/cloud-http.js', 'services/cloud-sync.js', CLOUD_TOOL]) {
      expect([...everReached]).toContain(m);
    }
  }, process.env.APRA_TEST_BREAK_EACH === '1' ? 180_000 : 60_000);
});
