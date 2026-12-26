import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Agent } from '../src/types.js';
import { ClaudeProvider } from '../src/providers/claude.js';
import { getProvider } from '../src/providers/index.js';

const state = vi.hoisted(() => ({ agent: undefined as unknown, sessionMember: undefined as string | undefined, exec: undefined as unknown }));
vi.mock('../src/utils/resolve-member.js', async (original) => ({
  ...(await original<object>()), resolveMember: () => state.agent ?? 'Member "x" not found.',
}));
vi.mock('../src/services/tool-scope.js', async (original) => ({ ...(await original<object>()), getSessionMemberId: () => state.sessionMember }));
vi.mock('../src/services/strategy.js', async (original) => ({ ...(await original<object>()), getStrategy: () => ({ execCommand: state.exec }) }));
vi.mock('../src/services/member-home.js', async (original) => {
  const actual = await original<typeof import('../src/services/member-home.js')>();
  return { ...actual, getMemberPathContext: async (agent: Agent) => (agent.agentType === 'local'
    ? { homeDir: os.homedir(), targetOs: undefined, source: 'local' as const } : { homeDir: '/home/someone', targetOs: 'linux' as const, source: 'probe' as const }) };
});

const { sessionRecord, sessionRecordSchema } = await import('../src/tools/session-record.js');

const ID = 'aaaaaaaa-1111-2222-3333-444444444444';
const call = (id: string, name: string, at: string, type = 'assistant') => ({ timestamp: at, type, message: { content: [{ type: 'tool_use', id, name, input: {} }] } });
const answer = (id: string, content: unknown, at: string, failed = false) => ({ timestamp: at, type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, ...(failed ? { is_error: true } : {}) }] } });
const LOG = [
  { type: 'summary' },
  { timestamp: '2026-01-02T10:00:05.000Z', type: 'user', message: { content: 'hello' } },
  { timestamp: '2026-01-02T10:00:00.000Z', type: 'attachment' },
  call('1', 'Read', '2026-01-02T10:00:06.000Z'), answer('1', 'line one', '2026-01-02T10:00:07.000Z'),
  // A copy of an answered call, as Claude writes it, must not undo the answer.
  call('1', 'Read', '2026-01-02T10:00:08.000Z', 'api-request-blob'), call('1', 'Read', '2026-01-02T10:00:08.000Z'),
  call('2', 'mcp__apra-fleet__kb_query', '2026-01-02T10:00:09.000Z'), answer('2', [{ type: 'text', text: 'timed out' }], '2026-01-02T10:00:10.000Z', true),
  call('3', 'PowerShell', '2026-01-02T10:00:11.000Z'),
  call('4', 'SomethingNew', '2026-01-02T10:00:12.000Z'), answer('4', '', '2026-01-02T10:00:13.000Z'),
].map(e => JSON.stringify(e)).join('\n') + '\n{"timestamp":"2026-01-02T09:';

describe('what a Claude session did', () => {
  const claude = new ClaudeProvider();
  it('started at its earliest entry', () => {
    expect(claude.sessionStartedAt(LOG)).toBe(Date.parse('2026-01-02T10:00:00.000Z'));
    expect(claude.sessionStartedAt('')).toBeNull();
    expect(claude.sessionStartedAt('{"type":"summary"}\nnot json')).toBeNull();
  });
  it('lists every tool call once, with its common name and what it answered', () => {
    expect(claude.sessionToolCalls(LOG)).toEqual([
      { tool: 'read_file', ok: true, refused: false, answer: 'line one' },
      { tool: 'kb_query', ok: false, refused: false, answer: 'timed out' },
      { tool: 'run_command', ok: false, refused: false, answer: '(no answer)' },
      { tool: 'SomethingNew', ok: true, refused: false, answer: '' },
    ]);
  });
  it('tells a call that was refused from one that ran and failed', () => {
    const refused = (text: string) => claude.sessionToolCalls([call('1', 'Bash', '2026-01-02T10:00:00.000Z'), answer('1', text, '2026-01-02T10:00:01.000Z', true)].map(e => JSON.stringify(e)).join('\n'))[0].refused;
    expect(refused('<tool_use_error>Error: No such tool available: Bash. Bash is disabled for this session')).toBe(true);
    expect(refused("Claude requested permissions to read from /etc/passwd, but you haven't granted it yet.")).toBe(true);
    expect(refused('This command requires approval')).toBe(true);
    expect(refused('This Bash command contains multiple operations. The following parts require approval: a, b')).toBe(true);
    expect(refused('Exit code 1\ncat: /etc/shadow: Permission denied')).toBe(false);
  });
});

describe('session_record', () => {
  let home: string;
  const local = () => ({ id: 'm', friendlyName: 'member', agentType: 'local', workFolder: path.join(home, 'work'), llmProvider: 'claude' }) as unknown as Agent;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'session-record-'));
    vi.spyOn(os, 'homedir').mockReturnValue(home);
    state.sessionMember = undefined; state.exec = vi.fn(); state.agent = local();
  });
  afterEach(() => { vi.restoreAllMocks(); fs.rmSync(home, { recursive: true, force: true }); });
  const store = (text: string) => {
    const file = getProvider('claude').resolveSessionLogPath(ID, path.join(home, 'work'), home);
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text);
  };
  const read = async (extra = {}) => JSON.parse(await sessionRecord({ member_name: 'member', session_id: ID, ...extra }));

  it('reads a local member, and returns answers only on request', async () => {
    store(LOG);
    const short = await read();
    expect(short).toMatchObject({ session_id: ID, started_at: '2026-01-02T10:00:00.000Z' });
    expect(short.tool_calls[0]).toEqual({ tool: 'read_file', ok: true, refused: false });
    expect((await read({ include_answers: true })).tool_calls[0]).toEqual({ tool: 'read_file', ok: true, refused: false, answer: 'line one' });
    expect(state.exec).not.toHaveBeenCalled();
  });
  it('reads a remote member through its own shell', async () => {
    state.agent = { ...local(), agentType: 'remote', os: 'linux', workFolder: '/srv/work' };
    state.exec = vi.fn(async () => ({ code: 0, stdout: LOG, stderr: '' }));
    expect((await read()).tool_calls).toHaveLength(4);
    expect((state.exec as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(`cat "/home/someone/.claude/projects/-srv-work/${ID}.jsonl"`);
    state.exec = vi.fn(async () => ({ code: 1, stdout: '', stderr: 'No such file' }));
    await expect(read()).rejects.toThrow(/no record of session .*No such file/);
    state.exec = vi.fn(async () => ({ code: 0, stdout: `[OUTPUT TRUNCATED -- full stdout saved to ${spilled}]\n${LOG}`, stderr: '' }));
    const spilled = path.join(os.tmpdir(), `fleet-stdout-${ID.replace(/[^0-9a-f]/g, '0').padEnd(8, '0')}.txt`); fs.writeFileSync(spilled, LOG);
    await expect(read()).rejects.toThrow(/too large/);
    expect(fs.existsSync(spilled)).toBe(false);
  });
  it('fails, rather than reporting nothing, when there is no proof', async () => {
    await expect(read()).rejects.toThrow(/no record of session/);
    store('{"type":"summary"}');
    await expect(read()).rejects.toThrow(/no dated entry/);
    state.agent = { ...local(), llmProvider: 'codex' };
    await expect(read()).rejects.toThrow(/not implemented for the provider codex yet/);
    state.agent = undefined;
    await expect(read()).rejects.toThrow(/not found/);
  });
  it('is not for member sessions, and takes no path as a session id', async () => {
    store(LOG); state.sessionMember = 'm';
    await expect(read()).rejects.toThrow(/E-FORBIDDEN/);
    for (const id of ['../../secret-file', 'abc"; rm -rf x', 'short']) expect(sessionRecordSchema.safeParse({ session_id: id }).success).toBe(false);
  });
});
