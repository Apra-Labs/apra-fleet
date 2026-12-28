import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

// The KB usage rules apra-fleet sends as MCP server `instructions`: generated
// from the fleet-kb plugin's rule source (the same rules its Claude Code
// SessionStart hook prints), capped, provider-neutral, and sent over real HTTP
// only to full-scope sessions on an install with a KB config -- never to a
// member session, which is how every session fleet dispatches (sprint roles
// included) connects.

import fs, { readFileSync } from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createHttpTransport, type HttpTransportHandle } from '../src/services/http-transport.js';
import { registerAllTools } from '../src/services/tool-registry.js';
import { getTokenIssuer, localWorkspaceId } from '../src/services/token-issuer.js';
import { sessionRegistry } from '../src/services/session-registry.js';
import { addAgent } from '../src/services/registry.js';
import { KB_USAGE_INSTRUCTIONS, KB_USAGE_RULES_VERSION } from '../src/services/knowledge/kb-usage-instructions.generated.js';
import { sessionInstructions } from '../src/services/knowledge/kb-session-instructions.js';
import { KB_CONFIG_PATH, KB_USAGE_RULES_OFF_PATH } from '../src/services/knowledge/kb-config.js';
import { makeTestAgent, backupAndResetRegistry, restoreRegistry, memberSecretRequestInit } from './test-helpers.js';

const ROOT = path.resolve(__dirname, '..');
const RECONNECT = { maxRetries: 0, maxReconnectionDelay: 100, initialReconnectionDelay: 100, reconnectionDelayGrowFactor: 1 };

describe('KB usage instructions text', () => {
  it('is the current output of the plugin rule source (re-run scripts/gen-kb-usage-instructions.mjs when not)', async () => {
    const gen = await import(pathToFileURL(path.join(ROOT, 'scripts', 'gen-kb-usage-instructions.mjs')).href);
    const onDisk = readFileSync(path.join(ROOT, 'src', 'services', 'knowledge', 'kb-usage-instructions.generated.ts'), 'utf-8');
    expect(onDisk.replace(/\r\n/g, '\n')).toBe(await gen.render());
  });

  it('carries every rule under 2,000 characters, ASCII only, naming no client', async () => {
    const hook = await import(pathToFileURL(path.join(ROOT, 'plugins', 'claude-code', 'fleet-kb', 'hooks', 'session-start.mjs')).href);
    expect(KB_USAGE_INSTRUCTIONS.length).toBeLessThanOrEqual(2000);
    expect(KB_USAGE_RULES_VERSION).toBe(hook.RULES_VERSION);
    for (const rule of [...hook.kbRules().core.slice(1), ...hook.kbRules().optional.slice(0, -1)]) {
      expect(KB_USAGE_INSTRUCTIONS).toContain(rule);
    }
    expect(KB_USAGE_INSTRUCTIONS).toMatch(/^6\. Never call kb_promote/m);
    expect(KB_USAGE_INSTRUCTIONS).not.toMatch(/claude|codex|copilot|gemini|antigravity|opencode|mcp__/i);
    expect(/^[\x20-\x7e\n]*$/.test(KB_USAGE_INSTRUCTIONS)).toBe(true);
  });

  it('sessionInstructions: base then the rules for a full-scope session with a KB config; the base alone, or nothing, otherwise', () => {
    expect(sessionInstructions({ memberSession: false, rulesWanted: true })).toBe(KB_USAGE_INSTRUCTIONS);
    expect(sessionInstructions({ memberSession: false, rulesWanted: true, base: 'B' })).toBe(`B\n\n${KB_USAGE_INSTRUCTIONS}`);
    expect(sessionInstructions({ memberSession: false, rulesWanted: false, base: 'B' })).toBe('B');
    expect(sessionInstructions({ memberSession: false, rulesWanted: false })).toBeUndefined();
    expect(sessionInstructions({ memberSession: true, rulesWanted: true, base: 'B' })).toBe('B');
    expect(sessionInstructions({ memberSession: true, rulesWanted: true })).toBeUndefined();
  });
});

// The built stdio server as a client starts it: its gate is wired in src/index.ts.
describe('KB usage instructions over stdio', { timeout: 60_000 }, () => {
  it.each([
    ['no KB config', false, false, false],
    ['a KB config', true, false, true],
    ['a KB config, rules turned off', true, true, false],
  ])('%s: the rules follow the server text only when wanted', async (_case, configured, off, sent) => {
    const entry = path.join(ROOT, 'dist', 'index.js');
    expect(fs.existsSync(entry), 'dist/ missing -- run npm run build first').toBe(true);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-kb-stdio-'));
    const data = path.join(home, '.apra-fleet', 'data');
    fs.mkdirSync(path.join(data, 'knowledge'), { recursive: true });
    if (configured) fs.writeFileSync(path.join(data, 'knowledge', 'config.json'), '{}');
    if (off) fs.writeFileSync(path.join(data, 'knowledge', 'usage-rules-off'), '');
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, APRA_FLEET_DATA_DIR: data, NODE_ENV: 'test' });
    const client = new Client({ name: 'kb-rules-stdio', version: '1.0.0' }, { capabilities: {} });
    try {
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, 'run', '--transport', 'stdio'], env, stderr: 'ignore' }));
      const text = client.getInstructions() ?? '';
      expect(text).not.toBe('');
      expect(text.endsWith(KB_USAGE_INSTRUCTIONS)).toBe(sent);
      if (!sent) expect(text).not.toContain('kb_query');
    } finally {
      await client.close().catch(() => {});
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe('the running HTTP server tells the fleet-kb hook that it sends the rules', { timeout: 60_000 }, () => {
  it('in server.json, read by the hook\'s own check', async () => {
    const hook = await import(pathToFileURL(path.join(ROOT, 'plugins', 'claude-code', 'fleet-kb', 'hooks', 'session-start.mjs')).href);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-kb-http-'));
    const data = path.join(home, 'data');
    const port = await new Promise<number>((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
    });
    const child = spawn(process.execPath, [path.join(ROOT, 'dist', 'index.js'), 'run'], {
      env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, APRA_FLEET_DATA_DIR: data, APRA_FLEET_PORT: String(port), NODE_ENV: 'test' },
      stdio: 'ignore', windowsHide: true,
    });
    try {
      expect(hook.runningServerSendsRules(data)).toBe(false);
      await vi.waitFor(() => expect(hook.runningServerSendsRules(data)).toBe(true), { timeout: 40_000, interval: 100 });
    } finally {
      if (child.exitCode === null) { child.kill('SIGKILL'); await new Promise((r) => child.once('exit', r)); }
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

// The first session pays for loading every tool module.
describe('KB usage instructions over HTTP', { timeout: 30_000 }, () => {
  const handles: HttpTransportHandle[] = [];
  const clients: Client[] = [];
  let memberId: string;
  let savedConfig: string | null;

  function setKbConfig(present: boolean): void {
    if (!present) { fs.rmSync(KB_CONFIG_PATH, { force: true }); return; }
    fs.mkdirSync(path.dirname(KB_CONFIG_PATH), { recursive: true });
    fs.writeFileSync(KB_CONFIG_PATH, JSON.stringify({ provider: 'sqlite' }));
  }

  beforeEach(() => {
    savedConfig = fs.existsSync(KB_CONFIG_PATH) ? readFileSync(KB_CONFIG_PATH, 'utf-8') : null;
    setKbConfig(true);
    backupAndResetRegistry();
    const agent = makeTestAgent({ friendlyName: 'kb-rules-member', workFolder: '/tmp/kb-rules-work' });
    addAgent(agent);
    memberId = agent.id;
  });
  afterEach(async () => {
    for (const c of clients.splice(0)) { try { await c.close(); } catch { /* ignore */ } }
    for (const h of handles.splice(0)) { try { await h.close(); } catch { /* ignore */ } }
    sessionRegistry.unregister(localWorkspaceId(), memberId);
    sessionRegistry.unregister(getTokenIssuer().workspaceId(), memberId);
    restoreRegistry();
    if (savedConfig === null) fs.rmSync(KB_CONFIG_PATH, { force: true });
    else fs.writeFileSync(KB_CONFIG_PATH, savedConfig);
  });

  async function instructionsFor(opts: { member?: string; bearer?: string } = {}): Promise<string | undefined> {
    const handle = await createHttpTransport({ registerTools: registerAllTools, preferredPort: 0 });
    handles.push(handle);
    const url = new URL(`http://127.0.0.1:${handle.port}/mcp`);
    if (opts.member) url.searchParams.set('member', opts.member);
    const client = new Client({ name: 'kb-rules-client', version: '1.0.0' }, { capabilities: {} });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(url, {
      reconnectionOptions: RECONNECT,
      requestInit: opts.bearer ? { headers: { Authorization: `Bearer ${opts.bearer}` } } : memberSecretRequestInit(),
    }));
    return client.getInstructions();
  }

  it('a full-scope (operator) session receives the KB usage rules', async () => {
    expect(await instructionsFor()).toBe(KB_USAGE_INSTRUCTIONS);
  });

  it('a full-scope session on an install with no KB config receives none', async () => {
    setKbConfig(false);
    expect(await instructionsFor()).toBeUndefined();
  });

  it('the KB config is checked per session: one written after the server started reaches the next session', async () => {
    setKbConfig(false);
    const handle = await createHttpTransport({ registerTools: registerAllTools, preferredPort: 0 });
    handles.push(handle);
    const connect = async (): Promise<string | undefined> => {
      const client = new Client({ name: 'kb-rules-client', version: '1.0.0' }, { capabilities: {} });
      clients.push(client);
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${handle.port}/mcp`), {
        reconnectionOptions: RECONNECT, requestInit: memberSecretRequestInit(),
      }));
      return client.getInstructions();
    };
    expect(await connect()).toBeUndefined();
    setKbConfig(true);
    expect(await connect()).toBe(KB_USAGE_INSTRUCTIONS);
  });

  it('a full-scope session receives none while the rules are turned off, and gets them again after', async () => {
    fs.writeFileSync(KB_USAGE_RULES_OFF_PATH, '');
    try {
      expect(await instructionsFor()).toBeUndefined();
    } finally {
      fs.rmSync(KB_USAGE_RULES_OFF_PATH, { force: true });
    }
    expect(await instructionsFor()).toBe(KB_USAGE_INSTRUCTIONS);
  });

  it('a ?member= session receives none', async () => {
    expect(await instructionsFor({ member: memberId })).toBeUndefined();
  });

  it('a dispatched role session (member JWT) receives none', async () => {
    const token = getTokenIssuer().issue({ member_id: memberId, role: 'doer', work_folder: '/tmp/kb-rules-work' });
    expect(await instructionsFor({ bearer: token })).toBeUndefined();
  });
});
