// A long execute_command over the REAL Streamable HTTP server (createHttpTransport
// + the real registerAllTools) must survive its caller going away, and must
// still stop on an explicit client cancel (notifications/cancelled, e.g. Esc).
//
// The MCP SDK aborts every in-flight request handler when the server-side
// transport closes (Protocol._onclose), exactly as it does for an explicit
// notifications/cancelled. Which client-side events close that transport:
//   (a) the POST response stream / socket drops   -> NOT closed (stream only)
//   (b) the client DELETEs the session             -> closed (a reconnecting
//       client releases its old session this way)
//   (c) the stream drops, then the idle sweep runs -> closed (eviction)
//   (d) notifications/cancelled for the request    -> explicit cancel
// Only (d) may kill the member process.
//
// The member strategy is faked: the dispatched command reports a pid (as the
// real FLEET_PID marker does) and then waits; the member's kill command for
// that pid (exactly OsCommands.killPid) is recorded and settles it, as killing
// the real process would. A kill is matched by the whole command, never by the
// pid digits: other commands carry the member's work folder, whose name can
// contain them (makeTestLocalAgent puts Date.now() in it).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import path from 'node:path';

const ctl = vi.hoisted(() => ({
  commands: [] as string[],
  kills: [] as string[],
  settle: null as null | ((code: number) => void),
  probeAborted: false,
}));

const MEMBER_PID = vi.hoisted(() => 4242);

vi.mock('../src/services/strategy.js', async () => {
  const { setStoredPid, clearStoredPid, getAgentOS, getAgentShell } = await import('../src/utils/agent-helpers.js');
  const { getOsCommands } = await import('../src/os/index.js');
  return {
    getStrategy: (agent: Agent) => ({
      execCommand: (cmd: string, _t?: number, _m?: number, onPid?: (pid: number) => void) => {
        ctl.commands.push(cmd);
        if (cmd.includes('LONG_RUNNING_MARKER')) {
          setStoredPid(agent.id, MEMBER_PID);
          onPid?.(MEMBER_PID);
          return new Promise((resolve) => {
            ctl.settle = (code) => {
              clearStoredPid(agent.id);
              resolve({ stdout: code === 0 ? 'finished' : '', stderr: '', code });
            };
          });
        }
        if (cmd === getOsCommands(getAgentOS(agent), getAgentShell(agent)).killPid(MEMBER_PID)) {
          ctl.kills.push(cmd);
          ctl.settle?.(137);
        }
        return Promise.resolve({ stdout: '', stderr: '', code: 0 });
      },
      testConnection: async () => ({ ok: true, latencyMs: 1 }),
      transferFiles: async () => ({ success: [], failed: [] }),
      close: () => {},
    }),
  };
});

import { createHttpTransport, type HttpTransportHandle } from '../src/services/http-transport.js';
import { registerAllTools } from '../src/services/tool-registry.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolScope } from '../src/services/tool-scope.js';
import type { Agent } from '../src/types.js';
import { addAgent } from '../src/services/registry.js';
import { getDetached, runningDetached } from '../src/services/detached-dispatch.js';
import { getStoredPid } from '../src/utils/agent-helpers.js';
// @ts-expect-error -- plain .mjs module without typings
import { StreamableHttpTransport } from '../packages/apra-fleet-client/src/client/transport.mjs';
// @ts-expect-error -- plain .mjs module without typings
import { ReconnectingHttpTransport } from '../packages/apra-fleet-client/src/client/reconnecting-transport.mjs';

async function initializedNotice(t: { send: (m: unknown) => Promise<void> }): Promise<void> {
  await t.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
}
import { makeTestLocalAgent, backupAndResetRegistry, restoreRegistry, memberSecretHeaders } from './test-helpers.js';

const MCP_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
const IDLE_MS = 1000;
const handles: HttpTransportHandle[] = [];

async function waitFor(cond: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function startServer() {
  let clock = 1_000_000;
  const handle = await createHttpTransport({
    registerTools: async (s: McpServer, scope?: ToolScope) => {
      await registerAllTools(s, scope);
      // Any other tool still sees an explicit cancel on extra.signal.
      s.registerTool('probe_wait', { description: 'waits for an abort' }, async (extra) => {
        await new Promise<void>((r) => extra.signal.addEventListener('abort', () => r()));
        ctl.probeAborted = true;
        return { content: [{ type: 'text', text: 'aborted' }] };
      });
    },
    preferredPort: 0,
    sessionIdleMs: IDLE_MS,
    idleSweepIntervalMs: 60 * 60 * 1000,
    now: () => clock,
  });
  handles.push(handle);
  return { handle, advance: (ms: number) => { clock += ms; } };
}

async function post(url: string, sid: string | undefined, body: unknown, signal?: AbortSignal): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { ...MCP_HEADERS, ...memberSecretHeaders(), ...(sid ? { 'mcp-session-id': sid } : {}) },
    body: JSON.stringify(body),
    signal,
  });
}

async function initialize(url: string): Promise<string> {
  const res = await post(url, undefined, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'disconnect-test', version: '1' } } });
  expect(res.status).toBe(200);
  const sid = res.headers.get('mcp-session-id')!;
  await res.text();
  await (await post(url, sid, { jsonrpc: '2.0', method: 'notifications/initialized' })).text();
  return sid;
}

/** Starts the long execute_command; resolves once the member reported its pid. */
async function startLongCommand(url: string, sid: string, memberId: string) {
  const abort = new AbortController();
  const res = post(url, sid, {
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: { name: 'execute_command', arguments: { member_id: memberId, command: 'echo LONG_RUNNING_MARKER', timeout_s: 600 } },
  }, abort.signal);
  // Most cases abort without ever awaiting `res`. If the abort lands before the
  // response headers arrive, fetch rejects with AbortError and nothing handles
  // it (vitest then exits 1 despite every test passing). Mark it handled here;
  // cases that do `await res` still see the real outcome.
  res.catch(() => {});
  await waitFor(() => ctl.settle !== null, 'dispatch running on the member');
  return { abort, res };
}

const killed = () => ctl.kills.length > 0;

let memberId: string;
beforeEach(() => {
  backupAndResetRegistry();
  ctl.commands = [];
  ctl.kills = [];
  ctl.settle = null;
  ctl.probeAborted = false;
  // The work folder name carries the pid digits on purpose: every command the
  // member gets includes it, and none of them may count as a kill.
  const member = makeTestLocalAgent({
    friendlyName: 'disconnect-member',
    workFolder: path.join(os.tmpdir(), `fleet-test-${MEMBER_PID}-${Math.random().toString(36).slice(2, 10)}`),
  });
  addAgent(member);
  memberId = member.id;
});

afterEach(async () => {
  ctl.settle?.(0);
  for (const h of handles.splice(0)) {
    try { await h.close(); } catch { /* ignore */ }
  }
  restoreRegistry();
});

describe('execute_command over real Streamable HTTP: caller disconnect vs explicit cancel', () => {
  it('(a) a dropped response stream does not close the session or kill the dispatch', async () => {
    const { handle } = await startServer();
    const sid = await initialize(handle.url);
    const { abort, res } = await startLongCommand(handle.url, sid, memberId);
    await res; // headers arrived: the SSE stream is open
    abort.abort(); // the socket drops
    await waitFor(() => handle.sessions.get(sid)?.openRequests === 0, 'server saw the stream close');
    await new Promise((r) => setTimeout(r, 100));
    expect(handle.sessions.has(sid)).toBe(true);
    expect(killed()).toBe(false);
  });

  it('(b) the client releasing its session (HTTP DELETE) does not kill the dispatch', async () => {
    const { handle } = await startServer();
    const sid = await initialize(handle.url);
    const { abort } = await startLongCommand(handle.url, sid, memberId);
    const del = await fetch(handle.url, { method: 'DELETE', headers: { ...memberSecretHeaders(), 'mcp-session-id': sid } });
    expect(del.status).toBe(200);
    abort.abort();
    await waitFor(() => !handle.sessions.has(sid), 'session closed');
    await new Promise((r) => setTimeout(r, 100));
    expect(killed()).toBe(false);

    // Visible while it runs, recorded when it ends; nothing left held.
    expect(runningDetached(memberId, 'execute_command')?.tool).toBe('execute_command');
    ctl.settle!(0);
    await waitFor(() => !!getDetached(memberId)?.finishedAt, 'detached outcome recorded');
    expect(getDetached(memberId)).toMatchObject({ tool: 'execute_command', outcome: 'ok', exitCode: 0 });
    expect(getStoredPid(memberId)).toBeUndefined();
  });

  it('(c) idle eviction after the stream dropped does not kill the dispatch', async () => {
    const { handle, advance } = await startServer();
    const sid = await initialize(handle.url);
    const { abort, res } = await startLongCommand(handle.url, sid, memberId);
    await res;
    abort.abort();
    await waitFor(() => handle.sessions.get(sid)?.openRequests === 0, 'server saw the stream close');
    advance(IDLE_MS + 1);
    expect(handle.sweepIdleSessions()).toBe(1);
    await new Promise((r) => setTimeout(r, 100));
    expect(killed()).toBe(false);
  });

  it('(d) an explicit notifications/cancelled still kills the dispatch', async () => {
    const { handle } = await startServer();
    const sid = await initialize(handle.url);
    const { abort } = await startLongCommand(handle.url, sid, memberId);
    await (await post(handle.url, sid, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7, reason: 'user pressed Esc' } })).text();
    await waitFor(killed, 'kill command sent to the member');
    abort.abort();
    expect(handle.sessions.has(sid)).toBe(true);
    expect(getDetached(memberId)).toBeUndefined();
  });

  it('(d2) an explicit cancel without a reason still kills the dispatch', async () => {
    const { handle } = await startServer();
    const sid = await initialize(handle.url);
    const { abort } = await startLongCommand(handle.url, sid, memberId);
    await (await post(handle.url, sid, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } })).text();
    await waitFor(killed, 'kill command sent to the member');
    abort.abort();
  });

  it('(e) the fleet server shutting down cancels the dispatch (nothing could bound it after exit)', async () => {
    const { handle } = await startServer();
    const sid = await initialize(handle.url);
    const { abort } = await startLongCommand(handle.url, sid, memberId);
    abort.abort();
    handles.splice(handles.indexOf(handle), 1);
    await handle.close();
    await waitFor(killed, 'kill command sent to the member');
    expect(getDetached(memberId)).toBeUndefined();
  });

  it('(e2) the fleet server shutting down also cancels a dispatch that already detached', async () => {
    const { handle } = await startServer();
    const sid = await initialize(handle.url);
    const { abort } = await startLongCommand(handle.url, sid, memberId);
    const del = await fetch(handle.url, { method: 'DELETE', headers: { ...memberSecretHeaders(), 'mcp-session-id': sid } });
    expect(del.status).toBe(200);
    abort.abort();
    await waitFor(() => !handle.sessions.has(sid), 'session closed');
    expect(runningDetached(memberId, 'execute_command')).toBeTruthy();
    expect(killed()).toBe(false);

    handles.splice(handles.indexOf(handle), 1);
    await handle.close();
    await waitFor(killed, 'kill command sent to the member');
    await waitFor(() => !!getDetached(memberId)?.finishedAt, 'detached record ended');
    expect(getDetached(memberId)).toMatchObject({ tool: 'execute_command', outcome: 'failed', exitCode: 137 });
  });

  // The fleet client releasing a session cancels ITS OWN unanswered calls
  // first, so programmatic callers keep kill-and-retry semantics.
  it('(f) fleet client close() cancels its in-flight call, so the server kills it', async () => {
    const { handle } = await startServer();
    const t = new StreamableHttpTransport(handle.url, { headers: memberSecretHeaders() });
    await t.start();
    await initializedNotice(t);
    await t.send({ jsonrpc: '2.0', id: 41, method: 'tools/call', params: { name: 'execute_command', arguments: { member_id: memberId, command: 'echo LONG_RUNNING_MARKER', timeout_s: 600 } } });
    await waitFor(() => ctl.settle !== null, 'dispatch running on the member');
    await t.close();
    await waitFor(killed, 'kill command sent to the member');
    expect(getDetached(memberId)).toBeUndefined();
  });

  it('(g) fleet client reconnect releases the old session and cancels its in-flight call first', async () => {
    const { handle } = await startServer();
    const rt = new ReconnectingHttpTransport(handle.url, { options: { headers: memberSecretHeaders() }, relocate: async () => handle.url });
    await rt.start();
    const oldSid = rt.sessionId as string;
    await initializedNotice(rt);
    await rt.send({ jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'execute_command', arguments: { member_id: memberId, command: 'echo LONG_RUNNING_MARKER', timeout_s: 600 } } });
    await waitFor(() => ctl.settle !== null, 'dispatch running on the member');
    await rt._reconnect(); // what the next send does after the old connection died
    expect(rt.sessionId).not.toBe(oldSid);
    expect(handle.sessions.has(oldSid)).toBe(false);
    await waitFor(killed, 'kill command sent to the member');
    expect(getDetached(memberId)).toBeUndefined();
    await rt.close();
  });

  it('an explicit cancel still aborts extra.signal for other tools', async () => {
    const { handle } = await startServer();
    const sid = await initialize(handle.url);
    const abort = new AbortController();
    void post(handle.url, sid, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'probe_wait', arguments: {} } }, abort.signal).catch(() => {});
    await new Promise((r) => setTimeout(r, 200));
    await (await post(handle.url, sid, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 9, reason: 'Esc' } })).text();
    await waitFor(() => ctl.probeAborted, 'probe tool saw the cancel');
    abort.abort();
  });
});
