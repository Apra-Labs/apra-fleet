import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

// One server log line per kb_* tool call, end to end over real HTTP: the real
// createHttpTransport and registerAllTools, a real MCP SDK client for a
// member's AGENT session. Only the kb_query handler is mocked. The log lines
// are read from the console mirror (logLine/logWarn write `[fleet] kb_call ...`).

const kbQueryMock = vi.hoisted(() => vi.fn());
vi.mock('../src/tools/kb-query.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/tools/kb-query.js')>();
  return { ...actual, kbQuery: kbQueryMock };
});

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHttpTransport, type HttpTransportHandle } from '../src/services/http-transport.js';
import { registerAllTools } from '../src/services/tool-registry.js';
import { addAgent } from '../src/services/registry.js';
import { fleetEvents } from '../src/services/event-bus.js';
import { sessionRegistry } from '../src/services/session-registry.js';
import { localWorkspaceId } from '../src/services/token-issuer.js';
import { resetMemberCallCounts } from '../src/services/member-call-counts.js';
import { formatKbCallLine, callerKind, errorCodeOf, KB_LOG_IDS_MAX, KB_LOG_QUERY_MAX } from '../src/services/knowledge/kb-call-log.js';
import { makeTestAgent, backupAndResetRegistry, restoreRegistry, memberSecretRequestInit } from './test-helpers.js';

const RECONNECT = { maxRetries: 0, maxReconnectionDelay: 100, initialReconnectionDelay: 100, reconnectionDelayGrowFactor: 1 };
const CONTENT = 'ENTRY-CONTENT-MUST-NEVER-BE-LOGGED';

let handle: HttpTransportHandle;
let memberId: string;
let errSpy: ReturnType<typeof vi.spyOn>;
const clients: Client[] = [];

beforeEach(async () => {
  backupAndResetRegistry();
  resetMemberCallCounts();
  kbQueryMock.mockReset();
  const agent = makeTestAgent({ friendlyName: 'kb-log-member', workFolder: '/tmp/kb-log-work' });
  addAgent(agent);
  memberId = agent.id;
  handle = await createHttpTransport({ registerTools: registerAllTools, preferredPort: 0 });
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  errSpy.mockRestore();
  for (const c of clients.splice(0)) { try { await c.close(); } catch { /* ignore */ } }
  try { await handle.close(); } catch { /* ignore */ }
  fleetEvents.removeAllListeners();
  sessionRegistry.unregister(localWorkspaceId(), memberId);
  resetMemberCallCounts();
  restoreRegistry();
});

async function agentSession(): Promise<Client> {
  const url = new URL(`http://127.0.0.1:${handle.port}/mcp`);
  url.searchParams.set('member', memberId);
  const client = new Client({ name: 'kb-call-log-agent', version: '1.0.0' }, { capabilities: {} });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(url, { reconnectionOptions: RECONNECT, requestInit: memberSecretRequestInit() }));
  return client;
}

/** The kb_call log lines written so far (console mirror). */
function kbCallLines(): string[] {
  return errSpy.mock.calls.map(c => String(c[0])).filter(l => /\bkb_call\b/.test(l));
}

describe('kb_* call log line (server)', () => {
  it('a member kb_query logs exactly one line: tool, member, session, query, ids, hit', async () => {
    kbQueryMock.mockResolvedValue(JSON.stringify({ l1_results: [{ id: 'id-1', title: CONTENT, content: CONTENT }, { id: 'id-2', summary: CONTENT }] }));
    const client = await agentSession();
    const r = await client.callTool({ name: 'kb_query', arguments: { query: 'cache eviction' } });
    expect(r.isError).toBeFalsy();
    const lines = kbCallLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('kb_query');
    expect(lines[0]).toContain('member=kb-log-member');
    expect(lines[0]).toContain('session=member');
    expect(lines[0]).toContain('origin=agent');
    expect(lines[0]).toContain('query="cache eviction"');
    expect(lines[0]).toContain('ids=[id-1,id-2] total=2 hit');
    expect(lines[0]).not.toContain(CONTENT);
  });

  it('a kb_query returning nothing logs empty', async () => {
    kbQueryMock.mockResolvedValue(JSON.stringify({ l1_results: [] }));
    const client = await agentSession();
    await client.callTool({ name: 'kb_query', arguments: { query: 'nothing here' } });
    const lines = kbCallLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('ids=[] total=0 empty');
  });

  it('a failing kb_* call logs one line with the error code', async () => {
    kbQueryMock.mockRejectedValue(Object.assign(new Error('E-KB-HTTP-UNREACHABLE: the KB server could not be reached'), {}));
    const client = await agentSession();
    await client.callTool({ name: 'kb_query', arguments: { query: 'will fail' } }).catch(() => undefined);
    const lines = kbCallLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('error=E-KB-HTTP-UNREACHABLE');
    expect(lines[0]).not.toContain(' hit');
  });

  it('non-kb tools write no kb_call line', async () => {
    const client = await agentSession();
    await client.callTool({ name: 'version', arguments: {} });
    expect(kbCallLines()).toHaveLength(0);
  });
});

describe('formatKbCallLine', () => {
  const base = { toolName: 'kb_query', caller: callerKind(undefined, false), elapsedMs: 3 };

  it('clips a long query and a long id list; logs ids only, never content', () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ id: `id-${i}`, title: CONTENT, content: CONTENT }));
    const line = formatKbCallLine({ ...base, input: { query: 'q'.repeat(500) }, resultText: JSON.stringify({ l1_results: rows }) });
    expect(line).toContain(`query="${'q'.repeat(KB_LOG_QUERY_MAX - 3)}..."`);
    expect(line).toContain('total=30');
    expect(line).toContain(`+${30 - KB_LOG_IDS_MAX} more`);
    expect(line).not.toContain('id-6,');
    expect(line).not.toContain(CONTENT);
    expect(line).toContain('member=none session=full');
  });

  it('logs the files/symbols filter when there is no query', () => {
    const line = formatKbCallLine({ ...base, input: { files: ['src/a.ts', 'src/b.ts'], symbols: ['fn'] }, resultText: '{"results":[]}' });
    expect(line).toContain('files="src/a.ts,src/b.ts"');
    expect(line).toContain('symbols="fn"');
  });

  it('a write tool with no row list logs ok, an engine-origin caller is marked', () => {
    const line = formatKbCallLine({ toolName: 'kb_capture', input: { title: 'T', content: CONTENT }, caller: callerKind('m1', true), elapsedMs: 1, resultText: '{"id":"x"}' }, 'm');
    expect(line).toContain(' ok ');
    expect(line).toContain('origin=engine');
    expect(line).not.toContain(CONTENT);
  });

  it('errorCodeOf prefers a typed code, then an E- code in the text, else error', () => {
    expect(errorCodeOf(Object.assign(new Error('x'), { code: 'E-FOO' }))).toBe('E-FOO');
    expect(errorCodeOf(new Error('failed: E-KB-BAR-1 details'))).toBe('E-KB-BAR-1');
    expect(errorCodeOf('plain')).toBe('error');
  });
});

describe('formatKbCallLine double quotes', () => {
  const caller = { session: 'full', origin: 'agent' } as const;

  it('a quoted repo_folder value cannot forge a repository field', () => {
    const line = formatKbCallLine({
      toolName: 'kb_query',
      input: { query: 'q', repo_folder: 'x" repository="evil' },
      caller,
      resultText: '{"l1_results":[]}',
      elapsedMs: 1,
    });
    expect(line.match(/repository=/g)).toBeNull();
    expect(line).toContain(`repo_folder="x' repository='evil"`);
  });

  it('a resolved repository is the only repository field even when a value carries one', () => {
    const line = formatKbCallLine({
      toolName: 'kb_query',
      input: { query: 'a" repository="evil', files: ['f" repository="evil'], symbols: ['s"x'], tag: 't"x' },
      caller,
      resultText: '{"l1_results":[]}',
      repository: 'example.test/real',
      elapsedMs: 1,
    });
    expect(line.match(/repository=/g)).toHaveLength(1);
    expect(line).toContain('repository="example.test/real"');
    expect(line.match(/"/g)).toHaveLength(10);
  });
});
