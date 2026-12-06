import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

// KB-off sprint: member sessions dispatched by a sprint launched with kb=off
// see no kb_* tools, and a kb_* call from such a member is refused naming the
// KB-off state. Real createHttpTransport + registerAllTools per session + a
// real MCP SDK client, as in member-session-scope.test.ts; the isolated test
// registry (tests/setup.ts) holds the member.
//
// The execute_prompt wiring is checked through the real executePrompt: its
// first step (the secret-token guard) is mocked to record the member's KB-off
// state at that moment and end the call, so no LLM is ever spawned.

const observedDuringDispatch = vi.hoisted(() => ({ memberId: '', states: [] as unknown[] }));

vi.mock('../src/services/secret-token.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/secret-token.js')>();
  const { memberKbOffState } = await import('../src/services/kb-off-members.js');
  return {
    ...actual,
    hasSecretToken: vi.fn(() => {
      observedDuringDispatch.states.push(memberKbOffState(observedDuringDispatch.memberId));
      return true;
    }),
  };
});

vi.mock('../src/tools/kb-query.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/tools/kb-query.js')>();
  return { ...actual, kbQuery: vi.fn(async () => '{"results":[]}') };
});

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHttpTransport, type HttpTransportHandle } from '../src/services/http-transport.js';
import { registerAllTools } from '../src/services/tool-registry.js';
import { addAgent } from '../src/services/registry.js';
import { MEMBER_ALLOWED_TOOLS } from '../src/services/member-tool-allowlist.js';
import { beginMemberKbOff, memberKbOffState, __clearAllMemberKbOff } from '../src/services/kb-off-members.js';
import { executePrompt, executePromptSchema } from '../src/tools/execute-prompt.js';
import { makeTestAgent, backupAndResetRegistry, restoreRegistry, memberSecretRequestInit } from './test-helpers.js';

const RECONNECT = { maxRetries: 0, maxReconnectionDelay: 100, initialReconnectionDelay: 100, reconnectionDelayGrowFactor: 1 };

const handles: HttpTransportHandle[] = [];
const clients: Client[] = [];
let memberId: string;

beforeEach(() => {
  backupAndResetRegistry();
  const agent = makeTestAgent({ friendlyName: 'kb-off-member', workFolder: '/tmp/kb-off-work' });
  addAgent(agent);
  memberId = agent.id;
  observedDuringDispatch.memberId = agent.id;
  observedDuringDispatch.states.length = 0;
});

afterEach(async () => {
  for (const c of clients.splice(0)) { try { await c.close(); } catch { /* ignore */ } }
  for (const h of handles.splice(0)) { try { await h.close(); } catch { /* ignore */ } }
  __clearAllMemberKbOff();
  restoreRegistry();
});

async function startServer(): Promise<HttpTransportHandle> {
  const handle = await createHttpTransport({ registerTools: registerAllTools, preferredPort: 0 });
  handles.push(handle);
  return handle;
}

async function connect(port: number, params: Record<string, string> = {}): Promise<Client> {
  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  url.searchParams.set('member', memberId);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const client = new Client({ name: 'kb-off-client', version: '1.0.0' }, { capabilities: {} });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(url, { reconnectionOptions: RECONNECT, requestInit: memberSecretRequestInit() }));
  return client;
}

async function toolNames(client: Client): Promise<string[]> {
  return (await client.listTools()).tools.map(t => t.name).sort();
}

const sorted = (xs: Iterable<string>) => [...xs].sort();
const kbTools = (names: string[]) => names.filter(n => n.startsWith('kb_'));
const nonKbMemberTools = sorted(MEMBER_ALLOWED_TOOLS.filter(n => !n.startsWith('kb_')));

describe('KB-off member sessions', { timeout: 30000 }, () => {
  it('a member session opened during a KB-off dispatch lists no kb_* tools (the rest of the allowlist is unchanged)', async () => {
    const handle = await startServer();
    const release = beginMemberKbOff(memberId, 'sprint-kb-off');
    const names = await toolNames(await connect(handle.port));
    expect(kbTools(names)).toEqual([]);
    expect(names).toEqual(nonKbMemberTools);
    release();
  });

  it('a member session without the KB-off state still lists every kb_* tool it lists today', async () => {
    const handle = await startServer();
    const names = await toolNames(await connect(handle.port));
    expect(names).toEqual(sorted(MEMBER_ALLOWED_TOOLS));
    expect(kbTools(names).length).toBeGreaterThan(0);
  });

  it('a kb_* call from a member session during a KB-off dispatch is refused with E-KB-OFF naming the sprint', async () => {
    const handle = await startServer();
    // Opened before the KB-off dispatch began, so it still lists kb_query.
    const member = await connect(handle.port);
    expect(await toolNames(member)).toContain('kb_query');
    const release = beginMemberKbOff(memberId, 'sprint-kb-off');
    const result = await member.callTool({ name: 'kb_query', arguments: { query: 'anything' } });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ text: string }>)[0].text;
    expect(text).toMatch(/^E-KB-OFF: kb_query refused/);
    expect(text).toContain('knowledge bank is OFF');
    expect(text).toContain('sprint-kb-off');
    expect(result.structuredContent).toMatchObject({ code: 'E-KB-OFF', kb: 'off', sprint_id: 'sprint-kb-off' });
    // A non-kb tool is unaffected.
    const version = await member.callTool({ name: 'version', arguments: {} });
    expect(version.isError).toBeFalsy();
    release();
  });

  it('the KB-off state never outlives its dispatch: after release a new session lists the kb_* tools and calls succeed', async () => {
    const handle = await startServer();
    const release = beginMemberKbOff(memberId, 'sprint-kb-off');
    const during = await connect(handle.port);
    expect(kbTools(await toolNames(during))).toEqual([]);
    release();
    release(); // idempotent
    expect(memberKbOffState(memberId)).toBeUndefined();
    const after = await connect(handle.port);
    expect(await toolNames(after)).toEqual(sorted(MEMBER_ALLOWED_TOOLS));
    const result = await after.callTool({ name: 'kb_query', arguments: { query: 'anything' } });
    expect(result.isError).toBeFalsy();
  });

  it('an engine-origin member session is not affected by the KB-off state', async () => {
    const handle = await startServer();
    const release = beginMemberKbOff(memberId, 'sprint-kb-off');
    const engine = await connect(handle.port, { origin: 'engine' });
    expect(await toolNames(engine)).toEqual(sorted(MEMBER_ALLOWED_TOOLS));
    const result = await engine.callTool({ name: 'kb_query', arguments: { query: 'anything' } });
    expect(result.isError).toBeFalsy();
    release();
  });

  it('the committed memory-contract refusal-kb-off fixture is what a member session gets', async () => {
    const fixture = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'memory-contract', 'v1', 'fixtures', 'kb_query', 'refusal-kb-off.json'), 'utf-8'));
    const handle = await startServer();
    const member = await connect(handle.port);
    const release = beginMemberKbOff(memberId);
    const result = await member.callTool({ name: fixture.tool, arguments: fixture.request });
    release();
    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0].text).toBe(fixture.error.message);
    expect((result.structuredContent as { code?: string }).code).toBe(fixture.expected_error_code);
  });

  it('overlapping holds keep the member KB-off until every hold is released', () => {
    const a = beginMemberKbOff(memberId, 'sprint-a');
    const b = beginMemberKbOff(memberId);
    a();
    expect(memberKbOffState(memberId)).toBeDefined();
    b();
    expect(memberKbOffState(memberId)).toBeUndefined();
  });
});

describe('execute_prompt kb_off', () => {
  it('accepts kb_off in its strict input schema', () => {
    expect(executePromptSchema.safeParse({ member_id: 'm', prompt: 'p', kb_off: true }).success).toBe(true);
    expect(executePromptSchema.safeParse({ member_id: 'm', prompt: 'p', kb_off: 'yes' }).success).toBe(false);
  });

  it('marks the member KB-off for exactly the duration of a kb_off dispatch, then clears it', async () => {
    await executePrompt(executePromptSchema.parse({ member_id: memberId, prompt: 'hello', kb_off: true, sprint_id: 'sprint-kb-off' }));
    expect(observedDuringDispatch.states).toEqual([{ sprintId: 'sprint-kb-off' }]);
    expect(memberKbOffState(memberId)).toBeUndefined();
  });

  it('a later dispatch without kb_off runs with the KB on', async () => {
    await executePrompt(executePromptSchema.parse({ member_id: memberId, prompt: 'hello', kb_off: true }));
    await executePrompt(executePromptSchema.parse({ member_id: memberId, prompt: 'hello' }));
    expect(observedDuringDispatch.states).toEqual([{}, undefined]);
    expect(memberKbOffState(memberId)).toBeUndefined();
  });
});
