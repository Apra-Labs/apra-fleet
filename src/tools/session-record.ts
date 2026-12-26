import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { removeSpillFiles } from '../services/cloud-beads-sync.js';
import { getMemberPathContext } from '../services/member-home.js';
import { resolveSessionLogPath } from '../services/stall/log-path-resolver.js';
import { psQuote, wrapStallPowerShell } from '../services/stall/read-log-tail.js';
import { getStrategy } from '../services/strategy.js';
import { getSessionMemberId } from '../services/tool-scope.js';
import { getProvider } from '../providers/index.js';
import type { Agent } from '../types.js';
import { getAgentOS, getAgentShell, isPosixShell } from '../utils/agent-helpers.js';
import { memberIdentifier, resolveMember } from '../utils/resolve-member.js';
import { resolveTilde } from './execute-command.js';

export const sessionRecordSchema = z.object({
  ...memberIdentifier,
  // It becomes part of a file name in a command on the member.
  session_id: z.string().regex(/^[A-Za-z0-9_-]{8,100}$/).describe('The session, as execute_prompt returned it in structuredContent.sessionId.'),
  include_answers: z.boolean().optional().describe('Also return what each tool call answered. Default false: answers can be large.'),
});

export type SessionRecordInput = z.infer<typeof sessionRecordSchema>;

/** session_record result: what a session really did, whatever its model says about it. */
export interface SessionRecordResult {
  session_id: string;
  started_at: string;
  tool_calls: { tool: string; ok: boolean; refused: boolean; answer?: string }[];
}

async function readLog(agent: Agent, file: string): Promise<string> {
  if (agent.agentType === 'local') return readFile(file, 'utf8');
  const command = isPosixShell(getAgentOS(agent), getAgentShell(agent))
    ? `cat "${file}"`
    : wrapStallPowerShell(`[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-Content -Raw -Encoding UTF8 -LiteralPath '${psQuote(file)}' -ErrorAction Stop`);
  const result = await getStrategy(agent).execCommand(command, 60_000);
  removeSpillFiles([result.stdout, result.stderr]); // a cut output is kept as a file, and this one holds a whole session
  if (result.code !== 0) throw new Error(result.stderr.trim().slice(0, 300) || `exit code ${result.code}`);
  // A cut record would hide the last calls, and so prove nothing.
  if (result.stdout.startsWith('[OUTPUT TRUNCATED')) throw new Error('the record is too large to read from here');
  return result.stdout;
}

/**
 * session_record -- when a session began and which tools it used, read from the
 * log that the member's LLM CLI keeps (the file stall detection polls).
 * Returns JSON SessionRecordResult; throws when there is nothing to prove it with.
 */
export async function sessionRecord(input: SessionRecordInput): Promise<string> {
  if (getSessionMemberId()) throw new Error('E-FORBIDDEN: a member session may not read session records');
  const agent = resolveMember(input.member_id, input.member_name);
  if (typeof agent === 'string') throw new Error(agent);
  const name = agent.llmProvider ?? 'claude';
  const provider = getProvider(name);
  if (!provider.sessionStartedAt || !provider.sessionToolCalls) {
    throw new Error(`session records are not implemented for the provider ${name} yet`);
  }
  const { homeDir, targetOs } = await getMemberPathContext(agent);
  const folder = agent.agentType === 'local' ? resolveTilde(agent.workFolder) : agent.workFolder;
  let log: string;
  try {
    log = await readLog(agent, resolveSessionLogPath(name, input.session_id, folder, homeDir, targetOs));
  } catch (err) {
    throw new Error(`no record of session ${input.session_id} on ${agent.friendlyName}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const startedAt = provider.sessionStartedAt(log);
  if (startedAt === null) throw new Error(`the record of session ${input.session_id} has no dated entry`);
  const result: SessionRecordResult = {
    session_id: input.session_id,
    started_at: new Date(startedAt).toISOString(),
    tool_calls: provider.sessionToolCalls(log).map(({ tool, ok, refused, answer }) => ({ tool, ok, refused, ...(input.include_answers ? { answer } : {}) })),
  };
  return JSON.stringify(result);
}
