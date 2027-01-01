import { escapePowerShellArgInner } from '../utils/shell-escape.js';
import { beginLiveVcsDispatch, renewLiveVcsSignIns } from '../services/live-vcs-renewal.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { v4 as uuid } from 'uuid';
import { z } from 'zod';
import { knownRepoRemoteUrl } from '../services/member-remote-url.js';
import { getStrategy } from '../services/strategy.js';
import { getOsCommands } from '../os/index.js';
import { getProvider } from '../providers/index.js';
import { getAgentOS, getAgentShell, touchAgent, getStoredPid, isPosixShellMember } from '../utils/agent-helpers.js';
import { updateAgent, getAgent } from '../services/registry.js';
import { memberIdentifier, resolveMember } from '../utils/resolve-member.js';
import { isRetryable, authErrorAdvice, workspaceNotTrustedAdvice, type PromptErrorCategory } from '../utils/prompt-errors.js';
import { vcsGitEnvPrefix } from '../services/vcs-git-env.js';
import { storedEnvSecrets } from '../utils/auth-env.js';
import { maskResult, maskStoredEnv, stageAuthEnv, removeMemberSecretFile, SecretDeliveryError, type StagedAuthEnv } from '../services/member-secret-env.js';
import { writeStatusline } from '../services/statusline.js';
import { getModelOverride } from '../services/user-config.js';
import { ensureCloudReady } from '../services/cloud/lifecycle.js';
import { getStallDetector, resolveSessionLogPath, type StallReason } from '../services/stall/index.js';
import { getCachedMemberPathContext } from '../services/member-home.js';
import { provisionAgents, remoteAgentsDir, loadCanonicalAgentSet } from '../services/agent-provisioner.js';
import { installedAgentRelPath } from '../cli/agent-transform.js';
import { ensureNoProjectAgentShadows } from '../services/agent-shadow.js';
import { escapeWindowsArg, escapeDoubleQuoted } from '../os/os-commands.js';
import { resolveTilde } from './execute-command.js';
import { setStoredPid, clearStoredPidIf } from '../utils/agent-helpers.js';
import { tryKillPid, killMemberPid, isPidAlive } from '../utils/pid-helpers.js';
import { noteDispatchPid } from '../utils/dispatch-pid-hook.js';
import { clearTreeKills, collectTreeKills } from '../utils/tree-kill-tracker.js';
import { watchCaller } from '../services/mcp-client-cancel.js';
import { markDetached, finishDetached, runningDetached, type DetachedDispatch } from '../services/detached-dispatch.js';
import { recoverOrphanedDispatch, probeRemoteProcess } from '../services/orphan-recovery.js';
import { hasSecretToken } from '../services/secret-token.js';
import { seedWorkspaceTrust } from '../utils/workspace-trust.js';
import { durableOutputPath } from '../os/linux.js';
import { LogScope, logLine, logWarn, maskSecrets, truncateForLog } from '../utils/log-helpers.js';
import { getLogPreviewChars } from '../services/user-config.js';
import { validateSubstitutionKeys, applySubstitutions } from '../services/substitution-engine.js';
import { sessionRegistry } from '../services/session-registry.js';
import { getTokenIssuer } from '../services/token-issuer.js';
import { resolveExpectedDemand, checkContextAdmission, recordSessionUsage } from '../services/context-admission.js';
import { recordKnownSession, isKnownSession } from '../services/known-sessions.js';
import { resolveBudgetScope, evaluateBudget, recordAndEvaluate, type BudgetUsageBlock } from '../services/budget-awareness.js';
import { dispatchCostFromCumulative } from '../services/session-cost.js';
import { sendMessage } from './send-message.js';
import { serverVersion } from '../version.js';
import { registerPending } from '../services/pending-responses.js';
import { inFlightAgents } from '../services/in-flight-agents.js';
import { beginMemberKbOff, kbOffDeniedToolNames } from '../services/kb-off-members.js';
import type { Agent, SSHExecResult } from '../types.js';
import type { AgentStrategy } from '../services/strategy.js';
import type { ProviderAdapter } from '../providers/index.js';
import type { ParsedResponse, PermissionDenial, TokenUsage, UsageLimitSignal, InvalidModelRejection } from '../providers/provider.js';
import { isMaxTurnsResponse } from '../providers/provider.js';
import { listProviderModels, forgetProviderModels, pickFallbackModel, describeAvailableModels } from '../services/provider-models.js';
import { preflightCheck } from '../services/preflight-check.js';
import { ensureAgyProject } from '../services/agy-project.js';
import { MODEL_TIERS, nearestServedTier, type ModelTier } from '../services/model-tier-resolution.js';
import { prepareLaunchSettings, removeLaunchSettings } from '../services/launch-settings.js';
import { sessionMcpInjectionAvailable, sessionMcpConfigPath, sessionMcpConfigIsPerDispatch, writeSessionMcpConfig, resolveSessionMcpAlwaysLoad } from '../services/session-mcp-config.js';
import { queryMemberToolErrors, defaultMemberErrorQueryDeps, type MemberErrorQueryDeps, type ToolErrorsReport } from '../services/member-error-query.js';


/**
 * execute_prompt's structured `usage` block. The cache counts are billed
 * prompt tokens reported separately from input_tokens (0 when the provider
 * reports none). DECISION: total_tokens stays input_tokens + output_tokens --
 * it is the context-window figure fleet-sprint's context admission reads, and
 * cache tokens are not added to it so admission behaviour is unchanged. Cost
 * consumers use cost_usd when present and otherwise price the four counts
 * themselves (see estimateDispatchCost).
 */
export interface StructuredUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  total_tokens: number;
  /** USD this dispatch cost as the provider CLI reported it (Claude: the
   *  per-dispatch delta of total_cost_usd). Absent when the provider reports
   *  no cost; a cost consumer must use this figure when present and price
   *  the token counts only when it is absent. */
  cost_usd?: number;
}

export function toStructuredUsage(u: TokenUsage): StructuredUsage {
  return {
    input_tokens: u.input_tokens,
    output_tokens: u.output_tokens,
    cache_read_input_tokens: u.cache_read_input_tokens ?? 0,
    cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0,
    total_tokens: u.input_tokens + u.output_tokens,
    ...(typeof u.cost_usd === 'number' ? { cost_usd: u.cost_usd } : {}),
  };
}

export interface ExecutePromptStructured {
  isError?: boolean;
  reason?: 'busy' | 'reserved' | 'dispatch_failed' | 'nonzero_exit' | 'max_turns_exhausted' | 'empty_response' | 'orphan_recovery_timeout' | 'workspace_not_trusted' | 'auth' | 'server' | 'overloaded' | 'insufficient_context_headroom' | 'budget_exhausted' | 'session_not_found' | 'fork_unsupported' | 'stalled' | 'agent_never_started' | 'max_total_time' | 'preflight_offline' | 'preflight_auth_missing' | 'preflight_auth_expired' | 'usage_limit' | 'permission_denied' | 'secret_delivery_unavailable'
    // The Claude launch was refused before any LLM call (services/launch-settings.ts).
    | 'project_redirects_model_traffic' | 'launch_settings_unavailable'
    // Early rejections (no LLM invoked unless noted): secret token in prompt,
    // invalid argument combinations (fork vs session_id/resume), bad
    // substitutions, provider none, named agent file missing, and interactive-
    // session delivery/timeout/death failures (interactive_failed: the prompt may
    // have been delivered, so it carries no dispatched:false).
    | 'secret_in_prompt' | 'invalid_arguments' | 'substitution_failed' | 'provider_none' | 'agent_file_not_found' | 'interactive_failed' | 'invalid_model';
  // The LLM's actual reply text on success. Callers that dispatch execute_prompt
  // via an MCP client only ever see structuredContent (the content array is
  // dropped when structuredContent is also present) -- this field exists so the
  // reply reaches them at all, rather than being stranded in the display text.
  response?: string;
  usage?: StructuredUsage;
  /** The session of the latest attempt, on every result of a launched
   *  dispatch (success and failure) when fleet knows it; an explicit resume of
   *  it is accepted. Absent when nothing was launched, the agent never started,
   *  or the provider creates its own id and had not reported it. On
   *  session_not_found: the id that was asked for. */
  sessionId?: string;
  /** The model id the dispatch ran on: the id the provider reported when it
   *  named one (modelSource 'reported'), else the id handed to the provider
   *  CLI after tier mapping (modelSource 'resolved'). Present on every result produced once the model
   *  was resolved -- success and typed failures (usage_limit,
   *  max_turns_exhausted, ...); absent on results returned before that
   *  (busy, reserved, preflight). */
  model?: string;
  /** Whether `model` was reported by the provider or is only the resolved id/alias. */
  modelSource?: 'reported' | 'resolved';
  /** Present on an 'insufficient_context_headroom' rejection (apra-fleet-eft.81.1). */
  detail?: { demand: number; headroom: number; window: number };
  /** Present on a successful dispatch that fits but lands inside the session's
   *  safety margin (apra-fleet-eft.81.1) -- a non-fatal heads-up, not an error. */
  contextWarning?: { message: string; detail: { demand: number; headroom: number; window: number } };
  /** Usage/budget block (apra-fleet-eft.80.2) attached to every result once
   *  the configured budget crosses its warning band, and to a
   *  budget_exhausted rejection. Named `budgetUsage` (not `usage`) to avoid
   *  colliding with the token-count `usage` field above. Carries source:
   *  'provider' (from a provider-native getUsage()) vs 'estimated' (fleet-side
   *  token-count fallback). */
  budgetUsage?: BudgetUsageBlock;
  /** Present on a 'usage_limit' rejection (apra-fleet-hzeb.2) -- the provider's
   *  detectUsageLimit() signal verbatim, so a caller (notably fleet-sprint) can
   *  read resumeAt/resumeAtSource/message without re-parsing the failure text. */
  usageLimit?: UsageLimitSignal;
  /** Present on a 'busy' rejection when the dispatch holding the member is one
   *  whose MCP caller disconnected (still running): its record, including the
   *  LLM session it runs in when known -- a caller can wait for it to end and
   *  then resume that session instead of re-running the work. */
  detachedDispatch?: DetachedDispatch;
  /** Present on a 'permission_denied' failure: the member CLI refused tool
   *  calls (actions, concrete targets, the compose_permissions grants that
   *  would allow them, and a hint). Any partial reply is in `response`. For
   *  Claude only with fail_on_permission_denial; AGY always. Also present as
   *  an extra field on a typed failure (max_turns_exhausted, auth, server,
   *  overloaded, workspace_not_trusted) or a non-strict Claude failure whose
   *  turn carried refusals -- the typed reason wins. */
  permissionDenied?: PermissionDenial;
  /** Present on a SUCCESSFUL dispatch whose session refused tool calls
   *  without failing it: a healable:false refusal (Claude auto/bypass mode:
   *  safety classifier or deny rule -- never grant it), or any Claude refusal
   *  when fail_on_permission_denial was not set. A warning, not a failure. */
  permissionWarning?: PermissionDenial;
  /** Present on a failure whose dispatch was stopped by a process-tree kill
   *  (max_total_time, stalled, agent_never_started, dispatch_failed after a
   *  timeout or cancel) when that kill left processes of the agent's tree
   *  alive on the member: their pids. Absent when the whole tree went down. */
  reapSurvivors?: number[];
  /** false on a failure where no prompt reached the member: an early
   *  rejection, a max_total_time that ran out of budget during setup, or a
   *  stop, cancel or stall before the first launch. Absent on every result
   *  of a launched dispatch; not every rejection sets it. */
  dispatched?: false;
  /** FYI, set when a dispatch ran: every error the member's fleet server
   *  recorded for this member in the last sinceSeconds seconds (this call's
   *  elapsed time plus a few seconds of slack) -- the dispatched agent's tool
   *  calls and any concurrent session of it, but not the engine's own calls
   *  as that member (origin engine). available:false, with detail, when
   *  they could not be read (e.g. an older member install without
   *  query_errors) -- never an empty list then. No action is taken on them. */
  toolErrors?: ToolErrorsReport;
  /** The tier that actually ran (cheap|standard|premium): the member's model_tiers
   *  key that supplied resolved_model. Equals the requested tier keyword ('standard'
   *  when model omitted) unless the member lacks that tier, in which case it names
   *  the nearest tier the member serves (round down first, then up). null when the caller passed a literal
   *  model id. Present on every result that got as far as model resolution. */
  resolved_tier?: 'cheap' | 'standard' | 'premium' | null;
  /** Concrete model string actually passed to the provider -- after a model
   *  fallback (see modelFallback), the fallback that ran. */
  resolved_model?: string;
  /** Present when the provider CLI refused the requested model and the
   *  dispatch was retried once on the first model the CLI lists: names both
   *  and says which setting to fix. A warning on whatever result follows. */
  modelFallback?: ModelFallbackWarning;
  /** Present on an 'invalid_model' failure: the refused model, the fallback
   *  tried (when one was), and the models the CLI accepts. */
  requestedModel?: string;
  fallbackModel?: string;
  availableModels?: string[];
  /** Warnings raised while preparing the dispatch (e.g. the member's agent
   *  project re-created on a fallback model). Also in the text as [WARN]. */
  warnings?: string[];
  [key: string]: unknown;
}

export interface ModelFallbackWarning {
  requestedModel: string;
  fallbackModel: string;
  message: string;
}

/** Failure classes that win over a permission denial carried in the same
 *  result: the caller acts on these (resume, re-provision, retry later). */
const TYPED_FAILURE_CATEGORIES: ReadonlySet<PromptErrorCategory> = new Set<PromptErrorCategory>(['auth', 'server', 'overloaded', 'workspace_not_trusted', 'max_turns']);

export interface ExecutePromptResult {
  text: string;
  structuredContent?: ExecutePromptStructured;
}

export const executePromptSchema = z.object({
  ...memberIdentifier,
  prompt: z.string().describe('The prompt to send to the LLM on the remote member'),
  session_id: z.string().optional().describe('Shorthand for explicit session resume. Equivalent to resume: "<session_id>". If provided, takes precedence over resume.'),
  resume: z.union([z.boolean(), z.string()]).default(true).describe(
    'Session-resume control (default: true). ' +
    'true = best-effort resume of the member\'s stored last session (a stale/unknown stored session, or one recorded by a different server build, transparently falls back to a fresh session). ' +
    'false = always start a fresh session. ' +
    'A session-id STRING = EXPLICIT resume of exactly that session, preferred over the member\'s stored session -- the caller asserts this prompt depends on that session\'s prior context, so an unknown/expired id is a TERMINAL error ' +
    '(structured {isError, reason: "session_not_found"}, NO LLM call, and NO fresh-session fallback) rather than a silent wrong-context dispatch. ' +
    'To continue earlier work, prefer the id over true: the stored last session may belong to another role or task. ' +
    'Every result of a launched dispatch, success or failure, returns structuredContent.sessionId when the session is known.'
  ),
  fork: z.union([z.boolean(), z.string()]).optional().describe(
    'Branch a NEW session from an existing one instead of continuing it in place. ' +
    'Mirrors resume\'s shape, but BRANCHES rather than continues: it mints a distinct new ' +
    'session id seeded from the source session\'s context, leaving the source session itself ' +
    'untouched. true = fork from the member\'s stored last session. A session-id STRING = fork ' +
    'from exactly that session. Mutually exclusive with resume (any non-default value, i.e. ' +
    'false or a session-id string) and with session_id (a resume shorthand) -- specifying fork ' +
    'together with either is rejected as a validation error before any member resolution or LLM ' +
    'call. NOTE: this field only covers the schema + the mutual-exclusivity guard; actual fork ' +
    'MODE RESOLUTION (minting/wiring the forked session) is implemented separately.'
  ),
  timeout_s: z.number().default(300).describe('Inactivity timeout in seconds -- always drives the stall detector\'s per-dispatch baseline threshold, measured against the member\'s own session transcript activity (default: 300s / 5 minutes). Omitting it yields a 300s baseline, a deliberate change from the previously silent 150s stall-detector default. Per-provider, it ALSO arms the exec-level rolling timer against this dispatch\'s stdout/stderr channel for Codex and Copilot, which have no pollable transcript; Claude and AGY take that exec-channel ceiling from max_total_s instead; and OpenCode keeps BOTH signals armed at once (this exec-channel timer plus coarse log-directory-mtime polling, combined with OR semantics -- either advancing counts as not-stalled), since its transcript signal is directory-level only, not a per-turn file (see ProviderAdapter.execTimeoutSource()).'),
  max_total_s: z.number().optional().describe('Hard ceiling in seconds, measured from the moment the call is received (setup such as member readiness and preflight counts) -- the command is killed after this total elapsed time regardless of activity and the call returns reason max_total_time, with the sessionId to resume by when the session is known. If omitted, there is no total time limit.'),
  max_turns: z.number().min(1).max(500).optional().describe('Max turns for claude -p (default: 50)'),
  fail_on_permission_denial: z.boolean().optional().describe('Strict permission handling (default: false). true = a tool call the member CLI refused fails the dispatch with reason "permission_denied" and a permissionDenied block (suggestedGrants to heal it with compose_permissions), even when the reply looks complete -- except a Claude refusal with healable:false (auto/bypass mode: safety classifier or deny rule) on a complete reply, which is only a permissionWarning. Omitted/false = each provider keeps its earlier behaviour: a complete Claude reply is a success carrying the refusals in permissionWarning; AGY refusals still fail permission_denied. Either way a max_turns / auth / server / overloaded result keeps its own reason, with the refusals attached as permissionDenied.'),
  model: z.string().optional().describe('Model tier ("cheap", "standard", "premium") or a specific model ID for power users. Prefer tier names -- the server resolves them to the correct model per provider. If omitted, defaults to the standard tier. Applies to both new and resumed sessions.'),
  substitutions: z.record(z.string(), z.string()).optional().describe(
    'Optional map of token name to replacement value. ' +
    'When provided, every occurrence of {{name}} in the prompt is replaced before the prompt is staged on the member. ' +
    'Keys must match [A-Za-z_][A-Za-z0-9_]*. Missing tokens cause the call to fail with no CLI invoked. ' +
    'Extra keys are silently ignored. Values are never logged.'
  ),
  agent: z.string().optional().describe(
    'Optional agent name to activate. ' +
    'For Claude: invokes claude --agent <name>. ' +
    'For AGY: invokes agy --agent <name>. ' +
    'For Codex: the session is told to load and follow the agent\'s role file first (codex exec has no --agent flag). ' +
    'Agent file must exist at the provider-specific path on the member: ' +
    'Claude: <workFolder>/.claude/agents/<name>.md or ~/.claude/agents/<name>.md; ' +
    'AGY: <workFolder>/.gemini/antigravity-cli/agents/<name>.md or ~/.gemini/antigravity-cli/agents/<name>.md; ' +
    'OpenCode: <workFolder>/.opencode/agents/<name>.md or ~/.config/opencode/agents/<name>.md; ' +
    'Codex: <workFolder>/.codex/agents/<name>.toml or ~/.codex/agents/<name>.toml -- ' +
    'the call is rejected with a clear error if neither is present.'
  ),
  sprint_id: z.string().optional().describe(
    'Opaque identity of the sprint issuing this dispatch. ' +
    'When provided, the server-side member-reservation check (see reservedBy below) ' +
    'compares this value directly against the reservation instead of falling back to ' +
    'this server process\'s APRA_FLEET_SPRINT_ID env var -- the same per-call value ' +
    'the caller passed to member_reservation reserve/release. Callers that never set a ' +
    'reservation, or that reserved and dispatch in the same process, should omit this; ' +
    'omitting it preserves the pre-existing env-var-based behavior exactly.'
  ),
  expected_context_tokens: z.number().positive().optional().describe(
    'Optional estimate of how many tokens this dispatch will add ' +
    'to the target session\'s context. When set (or context_size is set), the server ' +
    'compares it against the session\'s remaining context-window headroom BEFORE ' +
    'invoking the LLM: too little headroom rejects the call with ' +
    '{reason: "insufficient_context_headroom", detail: {demand, headroom, window}} and no ' +
    'spawn; a fit that lands inside the safety margin still proceeds but attaches a ' +
    'structured contextWarning. Wins over context_size when both are set. Omitting both ' +
    'fields disables the check entirely -- pre-existing behavior is unchanged.'
  ),
  context_size: z.enum(['S', 'M', 'L']).optional().describe(
    'Optional size-bucket shorthand for expected_context_tokens: ' +
    'S/M/L map to configured token estimates (fleet defaults, overridable via ' +
    'config.json\'s contextAdmission.sizeBucketTokens). Ignored when expected_context_tokens ' +
    'is also set.'
  ),
  kb_off: z.boolean().optional().describe(
    'Knowledge-bank-off dispatch (default false), for a sprint launched with the knowledge bank off. ' +
    'true = the dispatched session is denied every kb_* tool where the provider CLI has a per-dispatch ' +
    'deny flag (claude), whichever server the session connects to. On THIS server, for exactly the duration ' +
    'of this call, member sessions opened for this member (not engine-origin ones) list no kb_* tools and a ' +
    'kb_* call from one is refused with E-KB-OFF naming the KB-off sprint (sprint_id when given); this ' +
    'covers local members only, since the session of a remote member uses its own server. A remote member on a ' +
    'provider without a deny flag is not gated: a WARN is logged. The state is cleared when this call ends, ' +
    'however it ends, so a later dispatch without the flag sees the kb_* tools again. ' +
    'Omitted/false = unchanged behavior.'
  ),
}).strict();

export type ExecutePromptInput = z.infer<typeof executePromptSchema>;

export function buildFailureMessage(agentName: string, memberKind: 'local' | 'remote', result: SSHExecResult, provider: ProviderAdapter, parsed?: ParsedResponse): string {
  const output = result.stderr || result.stdout;
  // apra-fleet-p4f.2: prefer the already-parsed structured signal over the
  // stderr/stdout regex scan -- a max_turns-exhausted transcript can still
  // have auth-like noise in stderr (a stale warning, an unrelated retry
  // message, etc.) that would otherwise misclassify it as an auth failure.
  const category: PromptErrorCategory = isMaxTurnsResponse(parsed) ? 'max_turns' : provider.classifyError(output);
  if (category === 'max_turns') {
    return `[FAIL] Prompt on "${agentName}" was stopped after exhausting its turn limit (max_turns), not a genuine failure -- the model ran out of turns before finishing:
${output}`;
  }
  return category === 'auth'
    ? authErrorAdvice(agentName, memberKind)
    : `[FAIL] Prompt failed on "${agentName}":
${output}`;
}

// apra-fleet-25yl.2.1: the exec-level rolling deadline used for a provider
// whose ExecTimeoutSource is 'total_ceiling' when the caller supplied NO
// max_total_s -- i.e. there is no ceiling to mirror. 24h: large enough that it
// can never bind before any realistic dispatch or client-side deadline, and
// small enough to stay inside the int32 range setTimeout accepts (Infinity or
// MAX_SAFE_INTEGER overflow to "fire immediately", which would invert the
// decoupling into an instant kill). The alternative -- falling back to
// timeout_s -- is deliberately NOT taken: that is the exact coupling this
// removes, and for these providers timeout_s belongs to the StallDetector.
const EXEC_TIMER_NEVER_BINDS_MS = 86_400_000;

const FAILURE_STDERR_TAIL_CHARS = 2000;
const FAILURE_STDERR_TAIL_LINES = 20;
const FAILURE_EVENT_CHARS = 1000;

/**
 * GitHub #585: the diagnostic payload logged when execute_prompt's dispatch
 * exits non-zero -- the TAIL of stderr (the end is where CLIs print the
 * fatal error), capped by lines and characters, plus the last JSON
 * result/error event on stdout, capped. Redaction happens in logLine.
 */
export function formatPromptFailureTail(result: Pick<SSHExecResult, 'code' | 'stdout' | 'stderr'>): string {
  let stderrTail = (result.stderr ?? '').trimEnd();
  const lines = stderrTail.split('\n');
  if (lines.length > FAILURE_STDERR_TAIL_LINES) stderrTail = lines.slice(-FAILURE_STDERR_TAIL_LINES).join('\n');
  if (stderrTail.length > FAILURE_STDERR_TAIL_CHARS) stderrTail = stderrTail.slice(-FAILURE_STDERR_TAIL_CHARS);

  let lastEvent: string | undefined;
  const outLines = (result.stdout ?? '').split('\n');
  for (let i = outLines.length - 1; i >= 0 && lastEvent === undefined; i--) {
    const line = outLines[i].trim();
    if (!line.startsWith('{')) continue;
    try {
      const ev = JSON.parse(line) as { type?: unknown; is_error?: unknown; error?: unknown; subtype?: unknown };
      if (ev.type === 'result' || ev.type === 'error' || ev.is_error === true || ev.error !== undefined) {
        lastEvent = line.length > FAILURE_EVENT_CHARS ? line.slice(0, FAILURE_EVENT_CHARS) + '...[truncated]' : line;
      }
    } catch { /* not a JSON event line */ }
  }
  return JSON.stringify({ exit: result.code, stderrTail, ...(lastEvent !== undefined ? { lastEvent } : {}) });
}

/** GitHub #563: max_total_s time held back from every attempt for prompt-file
 *  cleanup and the response (see cleanupReserveMs in executePrompt). */
export const EXECUTE_PROMPT_CLEANUP_RESERVE_MS = 5000;

/** Longest a failed dispatch waits for its process-tree kill to report
 *  survivors (apra-fleet-lqdz.9) -- inside the cleanup reserve. */
export const REAP_COLLECT_CAP_MS = 4000;

const SERVER_RETRY_DELAY_MS = 5000;

// A prompt written whole into a single remote exec command line can exceed
// the SSH exec channel's / Windows CreateProcess's command-line ceiling once
// the Windows path's UTF-16LE + base64 -EncodedCommand encoding (~2.67x
// inflation) is applied -- observed live (2026-07-30, fleet-win-dev1): a
// Review dispatch embedding full `bd show --json` output (description +
// acceptance criteria) for 5 beads produced a garbled "Unable to exec ..."
// response instead of real review output, because the encoded command line
// was too long for the remote shell to exec at all. Doer dispatches (small,
// just branch + bead ids) never hit this; only the larger Review-phase
// prompts do -- and only on Windows, where the encoding overhead is worst.
// Chunking keeps every single exec command line bounded regardless of total
// prompt size, on both OS paths (POSIX has a much higher real-world ceiling
// but shares the same underlying single-exec-command-line hazard).
const REMOTE_PROMPT_CHUNK_CHARS = 4000;

function chunkContent(content: string): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < content.length; i += REMOTE_PROMPT_CHUNK_CHARS) {
    chunks.push(content.slice(i, i + REMOTE_PROMPT_CHUNK_CHARS));
  }
  return chunks.length > 0 ? chunks : [''];
}

async function writePromptFile(agent: Agent, strategy: AgentStrategy, promptFilePath: string, content: string): Promise<void> {
  if (agent.agentType === 'local') {
    fs.writeFileSync(promptFilePath, content, 'utf-8');
    return;
  }
  const promptFileName = path.basename(promptFilePath);
  const remoteDir = path.dirname(promptFilePath);
  const chunks = chunkContent(content);

  // apra-fleet-7dir.5.4: the PowerShell branch below is shell-INDEPENDENT as a
  // string (a single base64 `powershell -EncodedCommand` invocation, safe to
  // run from bash too), so a gitbash member would survive it. It is routed to
  // the POSIX branch anyway, so that one member class speaks exactly one shell
  // end to end: the sibling deletePromptFile's PowerShell branch cannot clean
  // up the durable stdout mirror (a POSIX /tmp path only bash resolves), and
  // splitting write/delete across two shells for one member would be the
  // harder invariant to keep true. The `cd "<folder>"` this branch emits is
  // the same POSIX form LinuxCommands.buildAgentPromptCommand already uses for
  // every gitbash dispatch, so it adds no new path-quoting exposure.
  if (!isPosixShellMember(agent)) {
    const escapedFolder = escapeWindowsArg(remoteDir);
    for (let i = 0; i < chunks.length; i++) {
      const setup = i === 0 ? `New-Item -Path '${escapedFolder}' -ItemType Directory -Force | Out-Null; ` : '';
      const cmdlet = i === 0 ? 'Set-Content' : 'Add-Content';
      const psScript = `${setup}Set-Location "${escapedFolder}"; ${cmdlet} -Path "${promptFileName}" -Value '${escapePowerShellArgInner(chunks[i])}' -NoNewline -Encoding UTF8`;
      const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
      // eslint-disable-next-line no-await-in-loop -- each chunk must land before the next appends
      await strategy.execCommand(`powershell -EncodedCommand ${encoded}`);
    }
  } else {
    const escapedFolder = escapeDoubleQuoted(remoteDir);
    for (let i = 0; i < chunks.length; i++) {
      const b64 = Buffer.from(chunks[i]).toString('base64');
      const redirect = i === 0 ? '>' : '>>';
      const mkdirPrefix = i === 0 ? `mkdir -p "${escapedFolder}" && ` : '';
      // eslint-disable-next-line no-await-in-loop -- each chunk must land before the next appends
      await strategy.execCommand(`${mkdirPrefix}cd "${escapedFolder}" && echo '${b64}' | base64 -d ${redirect} ${promptFileName}`);
    }
  }
}

/** Remove a dispatch's own files (extraPaths) and, unless keepPrompt, the
 *  member's prompt file, which every dispatch to that folder shares. */
async function deletePromptFile(agent: Agent, strategy: AgentStrategy, promptFilePath: string, extraPaths: string[] = [], keepPrompt = false): Promise<void> {
  if (keepPrompt && extraPaths.length === 0) return;
  if (agent.agentType === 'local') {
    if (!keepPrompt) { try { fs.unlinkSync(promptFilePath); } catch { /* ignore */ } }
    for (const p of extraPaths) {
      try { fs.unlinkSync(p); } catch { /* ignore */ }
    }
    return;
  }
  const promptFileName = path.basename(promptFilePath);
  const remoteDir = path.dirname(promptFilePath);

  // apra-fleet-7dir.5.4: gitbash members take the POSIX branch, matching
  // writePromptFile above -- the durable stdout mirror in `extraPaths` lives
  // at a POSIX /tmp path PowerShell would resolve to a different directory
  // entirely.
  if (!isPosixShellMember(agent)) {
    const escapedFolder = escapeWindowsArg(remoteDir);
    // extraPaths here are only staged credential files (absolute member
    // paths); PowerShell members have no durable stdout mirror.
    // Removed first, by absolute path, independent of the work folder.
    const extras = extraPaths.map(p => `Remove-Item -LiteralPath '${escapePowerShellArgInner(p)}' -Force -ErrorAction SilentlyContinue; `).join('');
    const psScript = keepPrompt ? extras : `${extras}Set-Location "${escapedFolder}"; Remove-Item "${promptFileName}" -Force -ErrorAction SilentlyContinue`;
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    await strategy.execCommand(`powershell -EncodedCommand ${encoded}`).catch(() => { /* ignore */ });
  } else {
    const escapedFolder = escapeDoubleQuoted(remoteDir);
    // apra-fleet-6z8.1: the durable stdout mirror is cleaned up in the SAME
    // round trip as the prompt file -- no extra exec per dispatch.
    const extras = extraPaths.map(p => ` "${escapeDoubleQuoted(p)}"`).join('');
    // extraPaths are absolute (durable mirror, staged credential files): removed
    // unconditionally, even when the work folder is gone and the cd fails.
    const extrasRm = extras ? `rm -f${extras}; ` : '';
    await strategy.execCommand(keepPrompt ? extrasRm : `${extrasRm}cd "${escapedFolder}" && rm -f ${promptFileName}`).catch(() => { /* ignore */ });
  }
}

/**
 * The model a tier request resolves to on a member, and the tier that model
 * actually belongs to. The tiers a member serves are the keys of its
 * model_tiers; a request for a tier it does not serve resolves to the NEAREST
 * served tier, rounding down first, then up (nearestServedTier) -- never a
 * refusal, so direct calls outside sprints keep working. `tier` names the
 * tier that runs, so a caller can see the request was not honoured.
 */
export function resolveTierForMember(agent: Agent, tier: string, provider: ProviderAdapter): { tier: ModelTier | null; model: string } {
  const memberTiers = agent.modelTiers;
  if (memberTiers) {
    const t = tier as keyof typeof memberTiers;
    if (memberTiers[t]) return { tier: tier as ModelTier, model: memberTiers[t] as string };
    const nearest = (MODEL_TIERS as readonly string[]).includes(tier) ? nearestServedTier(memberTiers, tier as ModelTier) : null;
    if (nearest) return { tier: nearest, model: memberTiers[nearest] as string };
    const first = Object.entries(memberTiers).find(([, v]) => Boolean(v));
    const key = first ? first[0] : null;
    return {
      tier: key && (MODEL_TIERS as readonly string[]).includes(key) ? key as ModelTier : null,
      model: (first ? first[1] : undefined) as string,
    };
  }
  return { tier: tier as ModelTier, model: provider.modelForTier(tier as ModelTier) };
}

export function resolveModelForTier(agent: Agent, tier: string, provider: ProviderAdapter): string {
  return resolveTierForMember(agent, tier, provider).model;
}

/**
 * apra-fleet-b4g.6: the auto-harvest dispatch (below) is a server-internal
 * kb_harvest call, not an LLM-supplied repo_remote_url like the other kb_*
 * tools' hot paths (apra-fleet-b4g.1). Re-exported from
 * services/member-remote-url.ts, which documents the no-guessing rule and is
 * shared with member_detail (the fleet-sprint engine's only source for it).
 */
export { knownRepoRemoteUrl };

/**
 * KB anchor for the fire-and-forget auto-harvest. A LOCAL member's folder is on
 * this host, so the anchor is the folder alone -- exactly what an interactive
 * kb_* call on that folder resolves (resolveSelfAnchor -> validateSelfFolder).
 * Adding the registration URL there would change the HTTP provider key and
 * X-Repository, giving the same folder a second provider. Only a REMOTE
 * member's folder lives on another host and needs knownRepoRemoteUrl().
 */
export function autoHarvestAnchor(agent: Agent, folder: string): { folder: string; remoteUrl?: string } {
  if (agent.agentType === 'local') return { folder };
  return { folder, remoteUrl: knownRepoRemoteUrl(agent) };
}

/**
 * The sprint id this server process dispatches on behalf of, or undefined when
 * run outside a sprint (e.g. a manual cli.mjs invocation). Sourced from
 * APRA_FLEET_SPRINT_ID, which the fleet-sprint spawner stamps into the per-sprint
 * server's environment (apra-fleet-eft.10.3). Read on every dispatch so a
 * reservation set/cleared mid-run is observed without a restart.
 */
export function currentSprintId(): string | undefined {
  const raw = process.env.APRA_FLEET_SPRINT_ID;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export { inFlightAgents };

/** The execute_prompt that holds each member, from the moment it claims it.
 *  stop_prompt sets `stopped`: a run still in setup then never launches, and
 *  the run it kills is not taken for a stale session or a passing fault and
 *  launched again by an internal retry.
 *  `sprintId` is the sprint the call came from (none: a manual prompt); it is
 *  what stop_prompt's sprint_id is compared with. `latePid`: the pid a run
 *  that was already ended reported afterwards; it is killed, never stored. */
export interface RunningDispatch { stopped: boolean; sprintId?: string; latePid?: number; interactive?: boolean }
export const runningDispatches = new Map<string, RunningDispatch>();

/** The dispatch was stopped, cancelled or declared stalled while no process
 *  was running, so the launch that would have followed did not happen. */
class LaunchRefusedError extends Error {
  constructor(message: string, readonly reason: 'dispatch_failed' | 'stalled' = 'dispatch_failed') { super(message); }
}

// Member ids whose remote agent files (planner.md, doer.md, _shared/, schemas/, ...)
// have already been probed/refreshed this server process uptime -- the #336
// provisioner is a real SSH round trip, so we pay that cost once per member per
// run rather than on every dispatch. Local members share the operator's home dir
// and never need this; providers with no remote agents dir (copilot) are
// cheap to check and also skipped.
export const provisionedRemoteAgents = new Set<string>();

/**
 * Bring a remote member's agent files current before dispatch (the 0.3.4->0.3.5
 * upgrade path: #336 only provisions on register_member/update_member, so an
 * already-registered member stays stale until this runs). Never throws --
 * provisioning failures must not block the prompt dispatch.
 */
async function ensureAgentFilesProvisioned(agent: Agent): Promise<void> {
  if (agent.agentType === 'local') return;
  if (provisionedRemoteAgents.has(agent.id)) return;
  provisionedRemoteAgents.add(agent.id);

  if (remoteAgentsDir(agent.llmProvider ?? 'claude') === null) return;

  try {
    const result = await provisionAgents(agent);
    if (result.warning) {
      // Probe or upload failed -- do not trust the cache, retry on next dispatch.
      provisionedRemoteAgents.delete(agent.id);
    }
  } catch {
    // warn-and-continue, same as register_member/update_member's wire-in, but
    // a transient failure must not permanently poison the cache.
    provisionedRemoteAgents.delete(agent.id);
  }
}

// All exit paths from executePrompt clear busy state via the finally block (inFlightAgents.delete + writeStatusline):
// (a) normal success: result.code === 0 -> finally sets idle and removes agent from inFlight
// (b) non-zero exit from execCommand: result.code !== 0 -> finally sets idle and removes agent from inFlight
// (c) exception in try block (auth, network, crash) -> catch records error type; finally sets offline or idle
// (d) AbortSignal/MCP client cancellation -> abortHandler kills PID, execCommand resolves, finally clears
// (e) stale session retry -> retried without session ID; finally clears on success or failure
// (f) server overload retry -> retried after delay; finally clears on success or failure
// (g) early returns before inFlightAgents.add (busy-rejection, reservation
//     conflict, no-LLM member): busy state never entered
// (h) preflight: the lock is claimed just before the preflight await (moved
//     here from the interactive/subprocess split further below, to close the
//     busy-check-to-lock-claim race window -- that split no longer calls
//     .add() itself, it relies on the claim made here). Both the {ok: false}
//     result path and preflightCheck() itself throwing release the lock
//     explicitly inline, since both return/rethrow before reaching any
//     finally block below

/**
 * apra-fleet-idb: liveness probe for a busy-locked member's backing process.
 * An inFlightAgents entry can outlive the process it was guarding -- a child
 * reaped without its 'close'/'error' handler ever firing (e.g. a hung SSH
 * channel that never signals exit, so the stored pid is never cleared), or an
 * interactive member's underlying claude process dying/disconnecting after
 * its session was registered -- permanently wedging the member: every future
 * dispatch would keep returning busy even though fleet_status's own
 * independent live-process check (src/tools/check-status.ts's
 * fleetProcessCheck) would report idle. Returns the confirmed-dead pid (used
 * only for the release warning) when the lock should self-heal, or undefined
 * when the member is genuinely busy.
 *
 * Conservative on ambiguity, deliberately: NO captured pid at all (neither an
 * interactive session pid nor a subprocess pid) is treated as still busy, not
 * as evidence of staleness -- a dispatch that has not reached its pid-capture
 * step yet must never be raced by a concurrent "self-heal" attempt. Only a
 * DEFINITIVE dead-pid reading releases the lock: the caller then kills the
 * stored pid, so a wrong reading ends a live run. A remote probe that fails
 * keeps the member busy until a later one answers. Meanwhile the run that
 * holds the lock releases it when it ends: with its process, when the
 * connection is lost, or at its time limit. A stall does not cover a dead CLI
 * whose channel a leftover child holds open while the probes fail: the stall
 * detector reads over the same connection, and a failed read is no stall. That
 * run lasts until its time limit (24 hours without max_total_s on providers
 * with a total ceiling only); stop_prompt frees the member at once.
 */
async function findDeadLockPid(agent: Agent, workspaceId: string): Promise<number | undefined> {
  // Interactive sessions are always local (register_member's interactive
  // bootstrap is gated to isLocal members) -- the same local
  // process.kill(pid, 0) probe the eft.28.1 dead-session guard uses further
  // below applies directly here. Falls back to the durable lastKnownPid
  // anchor exactly like that guard does, so a disconnected-then-reconnected
  // session (pid lost on the live SessionState) is still checkable.
  const session = sessionRegistry.get(workspaceId, agent.id);
  const interactivePid = session?.pid ?? sessionRegistry.lastKnownPid(workspaceId, agent.id);
  if (interactivePid !== undefined && !isPidAlive(interactivePid)) {
    return interactivePid;
  }

  // Subprocess dispatch pid (local strategy or remote-over-SSH/relay). A
  // remote pid lives in a DIFFERENT machine's pid namespace -- process.kill()
  // -based isPidAlive is meaningless there (it would almost always read back
  // ESRCH for a pid that simply does not exist on THIS machine, wrongly
  // declaring a genuinely-alive remote session dead and racing a duplicate
  // dispatch onto it). Probe it the same way orphan-recovery's lease-of-life
  // gate does instead: a fresh, independent SSH round trip, never the
  // (possibly wedged) channel that produced the stale lock.
  const subprocessPid = getStoredPid(agent.id);
  if (subprocessPid !== undefined) {
    const state = agent.agentType === 'local'
      ? (isPidAlive(subprocessPid) ? 'alive' : 'dead')
      : await probeRemoteProcess(getStrategy(agent), subprocessPid, getAgentOS(agent), getAgentShell(agent));
    if (state === 'dead') return subprocessPid;
    if (state === 'unknown') logWarn('busy_lock', `could not check whether pid=${subprocessPid} still runs on "${agent.friendlyName}" -- keeping the member busy`, agent);
  }

  return undefined;
}

// apra-fleet-eft.28.1: how often the interactive wait re-checks that the
// target member's claude process is still alive. This is the dispatch-level
// liveness/no-progress bound -- the member's process can die AFTER the
// pre-dispatch liveness check above (e.g. mid-turn, right after send_message
// lands) with no further signal ever arriving, so the wait for
// respond_to_message must not be the sole backstop up to the full timeout_s
// (which can be 3600s). A short, fixed poll interval keeps the surfaced
// error well under the playbook's <10min budget regardless of how large
// timeout_s is.
const INTERACTIVE_LIVENESS_POLL_MS = 5000;

/** Raised by waitForInteractiveResponse when the member's claude process is
 *  confirmed dead while a response is still pending -- distinguished from a
 *  plain "nobody answered in time" timeout so the caller can surface a more
 *  actionable terminal error. */
class InteractiveSessionDiedError extends Error {}

/**
 * Waits for the member's respond_to_message reply, racing that wait against
 * a periodic PID-liveness poll of the same session. Resolves/rejects as soon
 * as either side settles -- a dead PID short-circuits the wait instead of
 * letting it run out the full timeoutMs.
 */
function waitForInteractiveResponse(
  agent: Agent,
  workspaceId: string,
  msgid: string,
  timeoutMs: number,
  scope: LogScope,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const poller = setInterval(() => {
      if (settled) return;
      const session = sessionRegistry.get(workspaceId, agent.id);
      // apra-fleet-eft.50.1: fall back to the durable launch-pid anchor when the
      // live session lost its pid on a reconnect, so this in-flight poll can
      // still detect a dead persistent process on a retry that reused the
      // reconnected session -- not only when the session still carries its pid.
      const pid = session?.pid ?? sessionRegistry.lastKnownPid(workspaceId, agent.id);
      if (pid !== undefined && !isPidAlive(pid)) {
        settled = true;
        clearInterval(poller);
        scope.info(`[interactive] member process pid=${pid} died while awaiting a response -- aborting wait`);
        sessionRegistry.unregister(workspaceId, agent.id);
        reject(new InteractiveSessionDiedError(`member claude process (pid ${pid}) died while waiting for a response`));
      }
    }, INTERACTIVE_LIVENESS_POLL_MS);

    registerPending(msgid, timeoutMs).then(
      (res) => {
        if (settled) return;
        settled = true;
        clearInterval(poller);
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearInterval(poller);
        reject(err);
      },
    );
  });
}

/**
 * Interactive routing (apra-fleet-2xs.8): pushes the prompt to a connected
 * member's live session via send_message and waits for that member to call
 * respond_to_message with the matching reply_to. No subprocess, no SSH, no
 * prompt file, no stall detector on a log file -- the session is a
 * long-lived interactive process, not something this call spawns or owns.
 */
async function executePromptInteractive(
  agent: Agent,
  renderedPrompt: string,
  input: ExecutePromptInput,
  workspaceId: string,
  heuristicWarningSuffix: string,
  sprintId: string | null | undefined,
): Promise<string | ExecutePromptResult> {
  const timeoutS = input.timeout_s ?? 300;
  const scope = new LogScope('execute_prompt', `[interactive] timeout=${timeoutS}s ${truncateForLog(maskSecrets(input.prompt))}`, agent);

  const sendResult = await sendMessage({ member_id: agent.id, content: renderedPrompt }, workspaceId);
  const parsed = JSON.parse(sendResult);
  if (parsed.error) {
    scope.abort(`send failed: ${parsed.error}`);
    return {
      text: `[FAIL] Failed to deliver prompt to "${agent.friendlyName}" (interactive session): ${parsed.error}`,
      structuredContent: { isError: true, reason: 'interactive_failed', dispatched: false },
    };
  }
  // The session works on it from here, also after this call gave up waiting.
  noteDispatchPid(agent.id, sprintId, sessionRegistry.get(workspaceId, agent.id)?.pid ?? sessionRegistry.lastKnownPid(workspaceId, agent.id) ?? null, parsed.msgid);

  try {
    const reply = await waitForInteractiveResponse(agent, workspaceId, parsed.msgid, timeoutS * 1000, scope);
    const response = maskResult({ stdout: reply, stderr: '', code: 0 }, storedEnvSecrets(agent)).stdout;
    scope.ok('interactive response received');
    let output = `[RESULT] Response from ${agent.friendlyName}:\n\n${response}`;
    if (heuristicWarningSuffix) output += heuristicWarningSuffix;
    return output;
  } catch (err: any) {
    if (err instanceof InteractiveSessionDiedError) {
      scope.abort(err.message);
      return {
        text: `[ERROR] "${agent.friendlyName}"'s interactive claude process died while this dispatch was waiting for a response (${err.message}). The prompt was delivered but nothing will ever answer it -- re-launch the member (re-run register_member) before retrying.`,
        structuredContent: { isError: true, reason: 'interactive_failed' },
      };
    }
    scope.abort(`interactive timeout: ${err.message}`);
    // apra-fleet-eft.74.2: self-heal on interactive-route timeout. A session
    // with no verifiable live pid that just timed out is a phantom channel
    // (the eft.74 wedge): re-routing the NEXT execute_prompt to it would
    // silently re-burn the full timeout_s, forever (observed 5x 900s). Evict
    // it here so the next dispatch finds no interactive session and falls back
    // to the subprocess path. A session that DOES have a verifiably live pid is
    // left registered -- the member is alive, merely slow, so a later dispatch
    // may legitimately reach it interactively again.
    const timedOutSession = sessionRegistry.get(workspaceId, agent.id);
    const timedOutPid = timedOutSession?.pid ?? sessionRegistry.lastKnownPid(workspaceId, agent.id);
    const hasVerifiableLivePid = timedOutPid !== undefined && isPidAlive(timedOutPid);
    if (!hasVerifiableLivePid) {
      sessionRegistry.unregister(workspaceId, agent.id);
      scope.info(`[interactive] timed-out session for "${agent.friendlyName}" has no verifiable live pid (pid=${timedOutPid ?? 'none'}) -- evicting so the next dispatch falls back to subprocess`);
    }
    return {
      text: `[FAIL] Timed out waiting for "${agent.friendlyName}" to respond (interactive session, ${timeoutS}s). The prompt was delivered; the member may still respond late, but this call has given up waiting.`,
      structuredContent: { isError: true, reason: 'interactive_failed' },
    };
  }
}

/** Wall-clock bound on the post-dispatch query_errors read from a remote member. */
export const TOOL_ERRORS_QUERY_TIMEOUT_MS = 5_000;
/** Below this much of max_total_s left, the remote query is skipped (reported unavailable). */
const TOOL_ERRORS_MIN_BUDGET_MS = 2_000;
/** Mirrors the client's TIMEOUT_GRACE_MS (packages/apra-fleet-client deriveTimeoutMs). */
const CLIENT_DEADLINE_GRACE_MS = 30_000;
/**
 * Seconds added to the start of the toolErrors window: the member computes
 * "the last N seconds" only after the home probe, SSH connect and its binary
 * start, so an error in the call's first moments would otherwise fall out.
 */
export const TOOL_ERRORS_WINDOW_SLACK_S = 5;

let errorQueryDeps: MemberErrorQueryDeps | null = null;

/** Test-only: replace how toolErrors are read from a member. Pass null to restore. */
export function __setMemberErrorQueryDeps(deps: MemberErrorQueryDeps | null): void {
  errorQueryDeps = deps;
}

/** Set by the dispatch body once a prompt is sent to the member. */
interface DispatchTrack { agent?: Agent }

/**
 * The member's tool-call errors for the window this call ran, as an FYI on
 * the result. Never throws and never fails the dispatch: a remote query that
 * cannot run in time is reported as unavailable.
 *
 * Time bound for a remote member, so the read never pushes a finished
 * dispatch past a caller's deadline:
 * - max_total_s set: the read gets what is left of it (skipped under 2 s).
 * - timeout_s only: it is an inactivity timeout, not a total, so it bounds
 *   nothing by itself. But apra-fleet-client derives its request deadline
 *   from it (timeout_s + 30 s grace), so while that deadline may still be
 *   pending -- elapsed within [timeout_s - 2 s, timeout_s + 30 s] -- the read
 *   is skipped. Before that window a 5 s read ends well inside it; after it
 *   such a client has already given up.
 */
async function toolErrorsAfterDispatch(agent: Agent, startedAt: number, limits: { maxTotalS?: number; timeoutS?: number }, signal: AbortSignal | undefined): Promise<ToolErrorsReport> {
  const elapsedMs = Date.now() - startedAt;
  const sinceSeconds = Math.ceil(elapsedMs / 1000) + TOOL_ERRORS_WINDOW_SLACK_S;
  const skip = (detail: string): ToolErrorsReport => ({ available: false, sinceSeconds, detail });
  try {
    let timeoutMs = TOOL_ERRORS_QUERY_TIMEOUT_MS;
    if (agent.agentType !== 'local') {
      if (signal?.aborted) return skip('the call was cancelled, or its caller disconnected, before the errors were read');
      if (limits.maxTotalS !== undefined) {
        const left = limits.maxTotalS * 1000 - elapsedMs;
        if (left < TOOL_ERRORS_MIN_BUDGET_MS) return skip('max_total_s left no time to read the member errors');
        timeoutMs = Math.min(timeoutMs, left);
      } else if (limits.timeoutS !== undefined) {
        const clientDeadlineMs = limits.timeoutS * 1000;
        if (elapsedMs >= clientDeadlineMs - TOOL_ERRORS_MIN_BUDGET_MS && elapsedMs <= clientDeadlineMs + CLIENT_DEADLINE_GRACE_MS) {
          return skip('a client deadline derived from timeout_s may be about to expire, so the member errors were not read');
        }
      }
    }
    return await queryMemberToolErrors(agent, sinceSeconds, { timeoutMs, signal }, errorQueryDeps ?? defaultMemberErrorQueryDeps());
  } catch (err) {
    return skip(`could not read the member errors: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Attach toolErrors to a finished call's result -- only when a dispatch ran
 * (`dispatchedAgent` set) and the result already carries structuredContent:
 * adding structuredContent where there was none would change what MCP
 * callers read. Otherwise returns `result` untouched and never reads.
 * Exported for tests.
 */
export async function withToolErrors(
  result: string | ExecutePromptResult,
  dispatchedAgent: Agent | undefined,
  read: (agent: Agent) => Promise<ToolErrorsReport>,
): Promise<string | ExecutePromptResult> {
  if (!dispatchedAgent || typeof result === 'string' || !result.structuredContent) return result;
  const toolErrors = await read(dispatchedAgent);
  return { ...result, structuredContent: { ...result.structuredContent, toolErrors } };
}

export async function executePrompt(input: ExecutePromptInput, extra?: any): Promise<string | ExecutePromptResult> {
  const startedAt = Date.now();
  const track: DispatchTrack = {};
  const result = await executePromptResolved(input, extra, track);
  return withToolErrors(result, track.agent, agent =>
    toolErrorsAfterDispatch(agent, startedAt, { maxTotalS: input.max_total_s, timeoutS: input.timeout_s }, extra?.signal));
}

/** Output-only: the tier that actually ran and the concrete model passed to the provider. */
interface PromptResolution {
  resolved_tier?: 'cheap' | 'standard' | 'premium' | null;
  resolved_model?: string;
  /** Set when the CLI refused the requested model and the dispatch ran on a fallback. */
  model_fallback?: ModelFallbackWarning;
  /** Warnings raised while preparing the dispatch (e.g. member setup redone
   *  on a fallback model), surfaced on whatever result follows. */
  warnings?: string[];
}

/** What the dispatch learns while it runs, for the result that ends it. */
interface DispatchTap {
  model?: string;
  reportedModel?: string;
  onDetachedEnd?: (result: string | ExecutePromptResult | undefined, err?: unknown) => void;
  /** The latest attempt that was launched, absent when nothing was. sessionId:
   *  the id its command line named, replaced by the id the provider reported
   *  when its output could be read. Absent when the provider creates its own
   *  id and has not reported it. */
  attempt?: { agent: Agent; providerName: string; sessionId?: string };
}

/**
 * GitHub #1005: every result of a launched dispatch returns the session id of
 * its latest attempt, however it ended, and records it so that an explicit
 * resume of that id is accepted. Applied once here, so a new error path cannot
 * forget it. Not applied when:
 * - nothing was launched;
 * - the agent never started, so no session exists;
 * - the result is session_not_found, which names the id that was asked for.
 */
function withAttemptSession(result: string | ExecutePromptResult, attempt: DispatchTap['attempt']): string | ExecutePromptResult {
  if (!attempt || typeof result === 'string' || !result.structuredContent) return result;
  const sc = result.structuredContent;
  if (sc.reason === 'session_not_found') return result;
  if (sc.reason === 'agent_never_started') {
    return { ...result, text: `${result.text}\n\nThere is no session to resume.` };
  }
  const sessionId = sc.sessionId ?? attempt.sessionId;
  if (!sessionId) {
    if (!sc.isError) return result;
    return { ...result, text: `${result.text}\n\nNo session id to resume: ${attempt.providerName} creates its own session id and had not reported it yet.` };
  }
  recordKnownSession(attempt.agent.id, sessionId);
  const hint = sc.isError
    ? `\n\nSession: ${sessionId}. To continue it, call execute_prompt with resume: "${sessionId}".`
    : '';
  return { ...result, text: `${result.text}${hint}`, structuredContent: { ...sc, sessionId } };
}

/**
 * The concrete model id a dispatch ran on (after tier mapping) is stamped onto
 * every structuredContent produced once it was resolved -- success and typed
 * failures alike -- so callers can see which model actually served a dispatch.
 * resolved_tier/resolved_model report the tier that actually ran (after any
 * model_tiers fallback) and the model passed to the provider. Results returned
 * before resolution carry none.
 */
async function executePromptResolved(input: ExecutePromptInput, extra: any, track: DispatchTrack): Promise<string | ExecutePromptResult> {
  const resolution: PromptResolution = {};
  const tap: DispatchTap = {};
  let result: string | ExecutePromptResult;
  // kb_off: mark the member KB-off for exactly this call (released in the
  // finally, however the call ends).
  const releaseKbOff = beginKbOffForDispatch(input);
  try {
    result = await executePromptImpl(input, extra, tap, resolution, track);
  } catch (err) {
    tap.onDetachedEnd?.(undefined, err);
    throw err;
  } finally {
    releaseKbOff?.();
  }
  result = withAttemptSession(result, tap.attempt);
  // A dispatch whose caller disconnected: record how it ended, from the very
  // result the caller would have received.
  tap.onDetachedEnd?.(result);
  if (typeof result === 'object' && result !== null && resolution.resolved_model !== undefined) {
    result = {
      ...result,
      structuredContent: {
        ...(result.structuredContent ?? {}),
        resolved_tier: resolution.resolved_tier ?? null,
        resolved_model: resolution.resolved_model,
      },
    };
  }
  if (typeof result === 'object' && result !== null && resolution.warnings?.length) {
    result = {
      ...result,
      text: `${result.text}${resolution.warnings.map(w => `

[WARN] ${w}`).join('')}`,
      structuredContent: { ...(result.structuredContent ?? {}), warnings: [...resolution.warnings] },
    };
  }
  if (typeof result === 'object' && result !== null && resolution.model_fallback) {
    result = {
      ...result,
      text: `${result.text}\n\n[WARN] ${resolution.model_fallback.message}`,
      structuredContent: { ...(result.structuredContent ?? {}), modelFallback: resolution.model_fallback },
    };
  }
  if (tap.model && result && typeof result === 'object' && result.structuredContent
      && result.structuredContent.model === undefined) {
    // Prefer the id the provider itself reported; fall back to the id/alias
    // this server resolved and handed to the CLI, and say which it is.
    const model = tap.reportedModel ?? tap.model;
    const modelSource = tap.reportedModel ? 'reported' : 'resolved';
    return { ...result, structuredContent: { ...result.structuredContent, model, modelSource } };
  }
  return result;
}

/** Begin the member's KB-off hold for a kb_off dispatch; undefined when none applies. */
function beginKbOffForDispatch(input: ExecutePromptInput): (() => void) | undefined {
  if (input.kb_off !== true) return undefined;
  const agentOrError = resolveMember(input.member_id, input.member_name);
  if (typeof agentOrError === 'string') return undefined;
  return beginMemberKbOff(agentOrError.id, input.sprint_id);
}

async function executePromptImpl(input: ExecutePromptInput, extra: any, tap: DispatchTap, resolution: PromptResolution, track: DispatchTrack): Promise<string | ExecutePromptResult> {
  // GitHub #563: max_total_s is measured from HERE, handler entry -- cloud
  // readiness, preflight and agent provisioning are all charged to it, since
  // the client's own deadline (max_total_s + a fixed grace) starts at the call.
  const handlerStartedAt = Date.now();
  if (hasSecretToken(input.prompt)) {
    return {
      text: 'error: execute_prompt prompt contains {{secret.NAME}} token. Secrets must never be passed to LLM prompts. Use execute_command with {{secret.NAME}} instead.',
      structuredContent: { isError: true, reason: 'secret_in_prompt', dispatched: false },
    };
  }

  // apra-fleet-3swo.42: normalise `fork` ONCE, here, before any predicate is
  // derived from it. Previously `forkRequested` (below) checked
  // input.fork.length > 0 (untrimmed) while `explicitForkId` (further down)
  // checked input.fork.trim().length > 0 -- for a whitespace-only fork id the
  // two disagreed (forkRequested true, explicitForkId undefined), which
  // silently routed a caller's explicit-but-invalid fork id into the
  // fork===true best-effort path and could hand back a plain FRESH session
  // with no error. Both forkRequested and explicitForkId are now derived from
  // this single normalised value, so an all-whitespace or empty string can
  // never disagree with itself. Trimming a boolean/undefined value is a
  // no-op -- the ternary passes it through unchanged.
  const forkArg = typeof input.fork === 'string' ? input.fork.trim() : input.fork;
  // fork/resume mutual-exclusivity guard (apra-fleet-lmtg.4): fork branches a
  // NEW session from an existing one, resume continues IN PLACE -- the two
  // are semantically incompatible, so a call requesting both is rejected here,
  // before any member resolution or LLM invocation, rather than silently
  // preferring one. session_id is documented as pure resume shorthand, so its
  // mere presence also conflicts with fork even when the `resume` field
  // itself still holds its default. "Non-default resume" means any value
  // other than the schema default `true` (i.e. `false`, or an explicit
  // session-id string) -- default-true resume is left alone since fork mode
  // resolution (next task) supersedes it.
  // Deliberately NOT `forkArg.length > 0`: any STRING value of fork (including
  // '' and whitespace-only, once trimmed to '') is a fork REQUEST -- just one
  // whose explicit id turns out to be invalid (see explicitForkId below),
  // rejected with a terminal session_not_found rather than silently treated
  // as "no fork requested at all".
  const forkRequested = forkArg === true || typeof forkArg === 'string';
  if (forkRequested) {
    if (input.session_id !== undefined) {
      return {
        text: 'error: execute_prompt cannot set both "fork" and "session_id" -- session_id is resume shorthand, and fork branches a new session instead of resuming. Specify only one.',
        structuredContent: { isError: true, reason: 'invalid_arguments', dispatched: false },
      };
    }
    if (input.resume !== true) {
      return {
        text: 'error: execute_prompt cannot set both "fork" and a non-default "resume" -- fork branches a new session instead of resuming. Specify only one.',
        structuredContent: { isError: true, reason: 'invalid_arguments', dispatched: false },
      };
    }
  }

  // Validate substitution keys before any I/O or member resolution.
  if (input.substitutions !== undefined) {
    const keyCheck = validateSubstitutionKeys('execute_prompt', input.substitutions);
    if (!keyCheck.ok) {
      return { text: keyCheck.error, structuredContent: { isError: true, reason: 'substitution_failed', dispatched: false } };
    }
  }

  // Apply substitutions to the prompt string (or emit heuristic warning when omitted).
  let renderedPrompt = input.prompt;
  let heuristicWarningSuffix = '';

  if (input.substitutions !== undefined) {
    const result = applySubstitutions('execute_prompt', [{ label: 'prompt', content: input.prompt }], input.substitutions);
    if (!result.ok) {
      return { text: result.error, structuredContent: { isError: true, reason: 'substitution_failed', dispatched: false } };
    }
    renderedPrompt = result.outputs[0];
  } else {
    const warnResult = applySubstitutions('execute_prompt', [{ label: 'prompt', content: input.prompt }], undefined);
    if (warnResult.ok && warnResult.warning) {
      heuristicWarningSuffix = `\n\n[WARN] ${warnResult.warning}`;
    }
  }

  const promptFileName = `.fleet-task.md`;

  // Neither member_id nor member_name: typed invalid_arguments. A member that
  // is not found keeps its bare 'Member "x" not found.' text -- workflow
  // clients map exactly that text to MemberNotFoundError, which a structured
  // isError would turn into a generic AgentDispatchError.
  if (!input.member_id && !input.member_name) {
    return {
      text: 'Error: provide either member_id (UUID) or member_name (friendly name).',
      structuredContent: { isError: true, reason: 'invalid_arguments', dispatched: false },
    };
  }
  const agentOrError = resolveMember(input.member_id, input.member_name);
  if (typeof agentOrError === 'string') return agentOrError;
  let agent: Agent;
  try {
    // GitHub #563 review: a cold cloud start can take minutes. Bound it by the
    // max_total_s budget (minus the cleanup reserve) so a slow start returns
    // the typed max_total_time error before the client's own deadline. The
    // start itself keeps going in the background; the next call finds the
    // instance running.
    const cloudBudgetMs = input.max_total_s !== undefined
      ? Math.max(0, input.max_total_s * 1000 - Math.min(EXECUTE_PROMPT_CLEANUP_RESERVE_MS, Math.floor(input.max_total_s * 100)) - (Date.now() - handlerStartedAt))
      : undefined;
    const ready = ensureCloudReady(agentOrError as Agent); // auto-start if stopped
    if (cloudBudgetMs === undefined) {
      agent = await ready;
    } else {
      let budgetTimer: ReturnType<typeof setTimeout> | undefined;
      const outOfBudget = new Promise<null>((resolve) => { budgetTimer = setTimeout(() => resolve(null), cloudBudgetMs); });
      const raced = await Promise.race([ready, outOfBudget]).finally(() => clearTimeout(budgetTimer));
      if (raced === null) {
        ready.catch(() => { /* background start; outcome surfaces on the next call */ });
        return {
          text: `[FAIL] execute_prompt on "${(agentOrError as Agent).friendlyName}" exceeded max_total_s (${input.max_total_s}s) while waiting for the cloud member to start -- the start continues in the background; retry shortly.`,
          structuredContent: { isError: true, reason: 'max_total_time', dispatched: false },
        };
      }
      agent = raced;
    }
  } catch (err: any) {
    return `[FAIL] Failed to execute prompt on "${(agentOrError as Agent).friendlyName}": ${err.message}`;
  }

  // Server-side member reservation enforcement (apra-fleet-eft.10.3): a member
  // reserved by a DIFFERENT sprint may not be dispatched to. Mirrors the
  // inFlightAgents busy-rejection error path -- the error names the owning
  // sprint. A dispatch from the owning sprint (matching APRA_FLEET_SPRINT_ID)
  // or against an unreserved member proceeds unchanged, so behavior with no
  // reservations is identical to before. Checked before any busy state is
  // entered, closing the manual-CLI bypass the ledger alone could not.
  //
  // apra-fleet-eft.29.1: currentSprintId() alone (APRA_FLEET_SPRINT_ID on
  // THIS server process) is only correct when the launcher spawns a private
  // per-sprint server and stamps its env -- it is not for the eft.7.1
  // CLI/shared-fleet-server path, where cli.mjs attaches to an existing,
  // long-lived HTTP singleton it never spawns and so can never stamp. There,
  // APRA_FLEET_SPRINT_ID is unset (or stale from a different run), so a
  // member reserved by ITS OWN owning sprint was rejected as if from another
  // sprint. Prefer the per-call `sprint_id` -- the exact same opaque token
  // the caller already passed to member_reservation reserve/release (see
  // createMemberReservationClient / sprintMutexId in
  // packages/apra-fleet-se/fleet-sprint/runner.js) -- and fall back to
  // currentSprintId() only when the caller omits it, so existing
  // env-var-based callers/tests are unaffected.
  const owningSprint = agent.reservedBy ?? null;
  const dispatchSprintId = input.sprint_id ?? currentSprintId();
  if (owningSprint && owningSprint !== dispatchSprintId) {
    return {
      text: `[-] Member "${agent.friendlyName}" is reserved by sprint "${owningSprint}" and cannot accept a dispatch from another sprint. Wait for that sprint to release it, or force-release the reservation to recover.`,
      structuredContent: { isError: true, reason: 'reserved' },
    };
  }

  if (inFlightAgents.has(agent.id)) {
    // apra-fleet-idb: before honoring the busy rejection, verify the locked
    // session actually still has a live backing process -- see
    // findDeadLockPid's docstring for the full rationale. This is what keeps
    // fleet_status (which decides busy/idle from its own independent live
    // process check) and this dispatch gate from ever disagreeing: a stale
    // lock self-heals here instead of permanently wedging the member.
    const holder = runningDispatches.get(agent.id);
    const holderPid = getStoredPid(agent.id);
    const staleLockPid = await findDeadLockPid(agent, getTokenIssuer().workspaceId());
    // The answer is about the holder and pid from before the probe. If either
    // changed meanwhile, the lock belongs to a run that nobody checked.
    const sameHolder = runningDispatches.get(agent.id) === holder && getStoredPid(agent.id) === holderPid;
    if (!inFlightAgents.has(agent.id)) {
      // The holding run ended during the probe and released the member, so it
      // is free. That run may have stored a new session: re-read the member,
      // or a resume would continue the session from before it.
      agent = getAgent(agent.id) ?? agent;
    } else if (staleLockPid !== undefined && sameHolder) {
      logWarn('busy_lock', `orphaned busy-lock for "${agent.friendlyName}" -- locked pid=${staleLockPid} is confirmed dead; releasing the stale lock and proceeding with this dispatch instead of rejecting it as busy`, agent);
      inFlightAgents.delete(agent.id);
      clearStoredPidIf(agent.id, staleLockPid);
      getStallDetector().remove(agent.id);
      writeStatusline(new Map([[agent.id, 'idle']]));
    } else {
      const detached = runningDetached(agent.id, 'execute_prompt');
      return {
        text: detached
          ? `[FAIL] execute_prompt is already running for "${agent.friendlyName}": an earlier execute_prompt whose caller disconnected (${detached.disconnectedAt}, log inv=${detached.inv}) is still running. Wait for it to finish (member_detail shows its outcome; resume: true continues its session) or end it with stop_prompt.`
          : `[FAIL] execute_prompt is already running for "${agent.friendlyName}". Wait for the current call to finish before sending another.`,
        structuredContent: { isError: true, reason: 'busy', ...(detached ? { detachedDispatch: detached } : {}) },
      };
    }
  }

  // No-LLM members (apra-fleet-us9.14) are plain command executors -- neither
  // execute_prompt mode applies (there is no LLM to prompt in either a
  // subprocess or an interactive session). Rejected here, before any busy
  // state is entered, rather than relying on NoneProvider's methods to throw
  // deeper in either dispatch path.
  if (agent.llmProvider === 'none') {
    return {
      text: `[FAIL] "${agent.friendlyName}" has no LLM provider (llm_provider: "none") -- it is a plain command executor. Use execute_command instead.`,
      structuredContent: { isError: true, reason: 'provider_none', dispatched: false },
    };
  }

  // Claim the busy lock BEFORE the preflight await, not after (as it
  // originally was further below at the interactive/subprocess split).
  // preflightCheck can take up to ~30s on a cache miss; leaving the busy-check
  // (line ~546) and the lock claim ~150 lines apart left a window where two
  // near-simultaneous dispatches to the same member could both pass the busy
  // check (neither had claimed the lock yet), both await preflight, and both
  // proceed to double-dispatch. Every return path from here to the
  // interactive/subprocess split below (currently only the preflight-failure
  // return immediately following) must release this lock explicitly, since
  // it now returns AFTER the lock is claimed instead of before.
  inFlightAgents.add(agent.id);
  // apra-fleet-c98q: if anything between this claim and a try/finally that
  // owns the release throws (e.g. an SSH drop in writePromptFile), release
  // the lock and stall entry here and rethrow. Body deliberately not
  // reindented to keep this release fix minimal.
  let claimGuardActive = true;
  let clearedByStall = false;
  const running: RunningDispatch = { stopped: false, sprintId: dispatchSprintId };
  runningDispatches.set(agent.id, running);
  // stop_prompt and a stall release the member at once, so a newer run can
  // hold it while this one is still unwinding. From then on the busy lock, the
  // stall entry, the statusline, the stored pid and the prompt file belong to
  // the newer run. With no marker, nobody holds the member and cleaning up is
  // both safe and needed.
  const heldByNewerRun = (): boolean => {
    const holder = runningDispatches.get(agent.id);
    return holder !== undefined && holder !== running;
  };
  // Stricter, for launching: a run that was superseded does not get the member
  // back when the newer run ends and takes its marker away.
  const holdsMember = (): boolean => runningDispatches.get(agent.id) === running;
  const releaseMember = (): void => {
    if (heldByNewerRun()) return;
    inFlightAgents.delete(agent.id);
    getStallDetector().remove(agent.id);
    writeStatusline(new Map([[agent.id, 'idle']]));
  };
  // A stop, cancel or stall can arrive while no process runs, when there is
  // nothing to kill. What would follow must then be refused. Same choice of
  // signal as watchCaller: a caller that only disconnects does not count.
  const callerCancel: AbortSignal | undefined = extra?.cancelSignal ?? extra?.signal;
  const refuseIfEnded = (): void => {
    if (running.stopped) throw new LaunchRefusedError('stopped by stop_prompt');
    if (callerCancel?.aborted) throw new LaunchRefusedError('cancelled by the caller');
    if (clearedByStall) throw new LaunchRefusedError('stalled before anything was launched', 'stalled');
    if (!holdsMember()) throw new LaunchRefusedError('a newer run took over the member');
  };
  try {

  // Peek at session state early so the preflight check can skip interactive
  // members whose dispatch routes through a live MCP push channel, not SSH.
  const earlyWorkspaceId = getTokenIssuer().workspaceId();
  const earlySession = sessionRegistry.get(earlyWorkspaceId, agent.id);
  const isChannelCapable = !!earlySession?.channelCapable;

  // Pre-dispatch readiness check (apra-fleet preflight-check): verify
  // connectivity and LLM auth BEFORE the expensive prompt dispatch
  // (writePromptFile + CLI invocation). Catches expired OAuth, missing
  // credentials, and offline members in <1s instead of burning a full
  // round trip. Local members and interactive sessions are excluded
  // (local shares this machine's credentials; interactive sessions have
  // their own liveness probes). The check is cached for 60s so
  // back-to-back dispatches do not add latency.
  if (agent.agentType !== 'local' && !isChannelCapable) {
    let preflight: Awaited<ReturnType<typeof preflightCheck>>;
    try {
      preflight = await preflightCheck(agent);
    } catch (err) {
      // preflightCheck's own synchronous prologue (getStrategy/getProvider)
      // and its internal exec calls are not fully guarded -- if it throws
      // instead of resolving {ok: false}, the lock claimed above would
      // otherwise leak forever (no pid captured yet for findDeadLockPid's
      // stale-lock self-heal to recognize). Release and propagate unchanged
      // -- this preserves the exact same exception the caller would have
      // seen before the lock was claimed this early.
      if (!heldByNewerRun()) inFlightAgents.delete(agent.id);
      throw err;
    }
    if (!preflight.ok) {
      // R2-F5: use preflight-specific reason codes so fleet-sprint can
      // distinguish pre-dispatch failures from in-dispatch ones and avoid
      // inappropriate self-heal loops (e.g. re-provisioning auth when the
      // member is simply offline).
      const preflightReason: ExecutePromptStructured['reason'] =
        preflight.code === 'offline' ? 'preflight_offline'
        : preflight.code === 'auth_expired' ? 'preflight_auth_expired'
        : preflight.code === 'auth_missing' ? 'preflight_auth_missing'
        : 'dispatch_failed';
      // Release the lock claimed above -- this return happens before the
      // interactive/subprocess split's own add+finally cleanup ever runs.
      if (!heldByNewerRun()) inFlightAgents.delete(agent.id);
      return {
        text: `[FAIL] Pre-dispatch check failed for "${agent.friendlyName}": ${preflight.reason}`,
        structuredContent: {
          isError: true,
          reason: preflightReason,
        },
      };
    }
  }

  // Interactive routing (apra-fleet-2xs.8/us9.8, docs/cloud-fleet-architecture.md
  // section 6): if this member has a live MCP session connected right now,
  // route via send_message + wait-for-response instead of spawning a
  // subprocess. Decided tier-2-locally against THIS machine's session
  // registry only (never caller/hub-side state, per apra-fleet-2xs.8's own
  // scope note) -- so behavior is unaffected by whether execute_prompt is
  // invoked directly (Phase 1) or relayed through a future hub. Falls
  // through to the unchanged subprocess/SSH path below for every member
  // without a live session (the common case today, and always for members
  // that never opt into an interactive session).
  //
  // Gated by capability, not provider name (apra-fleet-cqa, eft.74 follow-up):
  // mode (b) -- server-push mid-session prompt injection -- was POC-proven on
  // Claude via the provider-branded `notifications/claude/channel` capability
  // (apra-fleet-us9.9's survey, docs/interactive-injection-provider-survey.md),
  // but the routing decision itself must be provider-agnostic: whatever the
  // provider, a session is only an interactive-routing candidate if it
  // actually declared that capability at MCP initialize time (recorded as
  // SessionState.channelCapable below). Codex is confirmed [FAIL]
  // today (no equivalent push mechanism) and so never ends up channelCapable in
  // practice, but that is a fact about what each provider adapter currently
  // advertises, not a name-based pre-filter here -- any provider that
  // implements the same MCP channel capability is picked up automatically. A
  // member CAN still have a live sessionRegistry entry (its per-folder
  // apra-fleet MCP entry gives it basic MCP tool access) without that meaning
  // it can receive or act on this push -- routing to it anyway would silently
  // spend the full timeout_s waiting for a response that can never arrive.
  // R2-F3: re-query session registry after the preflight await (10-20s) so
  // interactive routing sees sessions that became channelCapable during that
  // window, rather than using the stale pre-preflight snapshot.
  const workspaceId = getTokenIssuer().workspaceId();
  const rawSession = sessionRegistry.get(workspaceId, agent.id);
  // apra-fleet-eft.74.1: interactive routing requires the EXPLICIT channel
  // opt-in handshake, not mere JWT registration. A plain subprocess
  // connect-back (a Doer that opened an MCP tool-access session with a member
  // JWT but never declared the `claude/channel` capability) registers a live
  // `server` here, yet can never receive the `notifications/claude/channel`
  // push -- routing to it would enqueue a message nothing reads and burn the
  // full timeout_s on every later dispatch (the eft.74 wedge). Only a
  // channel-capable session is an interactive-routing candidate; anything else
  // (including that Doer's live tool session, which must be left untouched)
  // falls through to the unchanged subprocess path below.
  let interactiveSession = rawSession?.channelCapable ? rawSession : undefined;
  // apra-fleet-eft.50.1: resolve the pid to test FRESH on every dispatch
  // (never cached from a prior attempt) and fall back to the durable
  // launch-pid anchor when this reused session lost its own pid on a
  // reconnect. This is what re-arms the dead-session guard on a retry attempt
  // 2+ exactly as on attempt 1: the specific eft.50 ordering (attempt 1 fails
  // clean, attempt 2 targets a now-dead reconnected session) used to slip
  // through here because the reconnected SessionState had pid=undefined, so the
  // check below was skipped and the caller hung on the dead channel.
  const interactivePid = interactiveSession?.pid
    ?? sessionRegistry.lastKnownPid(workspaceId, agent.id);
  if (interactiveSession?.server && interactivePid !== undefined && !isPidAlive(interactivePid)) {
    // apra-fleet-eft.28.1/eft.28.5: never reuse a persistent interactive
    // session whose underlying member claude process has already died. Before
    // eft.28.1, a dead launch-time process (e.g. it crashed before ever
    // producing a plan) left a `server` entry in sessionRegistry that looked
    // reusable -- send_message would happily enqueue to it, but nothing would
    // ever call respond_to_message, so the caller silently burned the full
    // timeout_s (observed up to 3600s in apra-fleet-eft.28) with zero
    // fleet-server log output and no watchdog coverage.
    //
    // eft.28.5 changes what happens once the death is detected: instead of
    // surfacing a terminal dispatch_failed error that forces a manual
    // register_member, EVICT the dead session and FALL THROUGH to a fresh
    // non-interactive (subprocess) dispatch below -- i.e. re-dispatch fresh
    // instead of blocking on waitForInteractiveResponse. The bug in
    // apra-fleet-eft.28 was precisely that a dead session was reused "rather
    // than detecting its death and spawning a fresh dispatch"; this does the
    // spawning. If the fresh subprocess dispatch itself cannot start it
    // returns its own terminal error, so nothing ever hangs.
    //
    // The liveness check now fires for connect-back interactive sessions too:
    // http-transport carries the launch-time pid forward across re-registration
    // (eft.28.5), so `pid` is no longer undefined for a member that registered
    // via register_member and then connected back -- the exact real-fleet
    // repro that evaded eft.28.1.
    //
    // apra-fleet-eft.50.1: eft.28.5's carry-forward still lost the pid when a
    // reconnect happened AFTER the prior SessionState was already unregistered
    // (priorPid lookup found nothing), so a retry attempt 2+ reused a
    // pid=undefined session and hung. `interactivePid` above now back-stops
    // that with sessionRegistry.lastKnownPid, the durable per-member launch-pid
    // anchor, so this guard re-arms on EVERY dispatch attempt that reuses an
    // interactive session, not just the first. It stays undefined only for
    // sessions that never had a captured PID at all (e.g. tests, or a provider
    // that never went through register_member's local spawn path); those are
    // left to the pre-existing interactive behavior, unchanged.
    const deadScope = new LogScope('execute_prompt', `[interactive] session liveness check pid=${interactivePid}`, agent);
    sessionRegistry.unregister(workspaceId, agent.id);
    deadScope.info(`member claude process (pid ${interactivePid}) for "${agent.friendlyName}" is dead -- evicting the stale interactive session and re-dispatching fresh (non-interactive)`);
    interactiveSession = undefined;
  }
  // Project-level <workFolder>/.claude/agents files take precedence over the
  // user-level role set; quarantine untracked shadows, report tracked ones on
  // every dispatch. Runs before the interactive/subprocess split so both paths
  // are covered, local members included. Independent of the user-level
  // provisioning below (compares against the canonical set). Never throws.
  const shadowWarning = await ensureNoProjectAgentShadows(agent);
  if (shadowWarning) heuristicWarningSuffix += `\n\n[WARN] ${shadowWarning}`;
  if (interactiveSession?.server) {
    // Lock already claimed above, before the preflight await -- do not
    // re-add here (Set.add would be a harmless no-op, but keeping a second
    // add site invites the lock and its release to drift out of sync).
    writeStatusline(new Map([[agent.id, 'busy']]));
    claimGuardActive = false;
    try {
      refuseIfEnded();
      running.interactive = true;
      return await executePromptInteractive(agent, renderedPrompt, input, workspaceId, heuristicWarningSuffix, dispatchSprintId);
    } finally {
      releaseMember();
    }
  }

  // Lock already claimed above, before the preflight await.

  // AGY: every dispatch is bound to the member's own agy project with
  // --project; without it agy silently runs under the machine-wide
  // default-cli-project. A member without a verified project (registered
  // before project binding, or whose project file is gone/corrupt) gets one
  // here. Failure is terminal -- never a dispatch without --project.
  let agyProjectId: string | undefined;
  if (agent.llmProvider === 'agy') {
    try {
      const ensured = await ensureAgyProject(agent);
      agyProjectId = ensured.projectId;
      if (ensured.modelWarning) (resolution.warnings ??= []).push(ensured.modelWarning);
    } catch (e: any) {
      releaseMember();
      return {
        text: `[FAIL] execute_prompt on "${agent.friendlyName}" rejected -- the member's agy project could not be provisioned: ${e?.message ?? String(e)}. No LLM call was made.`,
        structuredContent: { isError: true, reason: 'dispatch_failed' },
      };
    }
  }

  await ensureAgentFilesProvisioned(agent);
  const stallDetector = getStallDetector();
  // GitHub #562: which stall fired -- a frozen transcript, or a session log
  // that never appeared at its authoritative path (the agent never started).
  let stallReason: StallReason = 'stalled';
  // apra-fleet-3c9.1: a CONFIRMED stall must not only kill the remote pid but
  // also cancel the in-flight strategy.execCommand() promise. Before this, the
  // client kept waiting out its full deriveTimeoutMs deadline after the
  // server-side work had already died (the 60.5-min hung dispatch in
  // apra-fleet-3c9). onStall aborts this controller; its signal is merged into
  // the signal handed to every execCommand below (see dispatchSignal), so a
  // confirmed stall settles the pending dispatch immediately and surfaces a
  // typed 'stalled' error instead of hanging.
  const stallAbortController = new AbortController();
  // apra-fleet-25yl.1.2: input.timeout_s is the real per-dispatch stall
  // baseline now, not merely an inactivity kill on stdout/stderr -- see the
  // schema description on `timeout_s` above. A caller that omits timeout_s
  // gets a 300s baseline (the schema default), a deliberate change from the
  // previously silent 150s DEFAULT_STALL_THRESHOLD_MS fallback.
  const stallThresholdMs = (input.timeout_s ?? 300) * 1000;
  // Before the entry exists: a stopped run must not replace a newer run's.
  refuseIfEnded();
  stallDetector.add(agent.id, {
    sessionId: null,
    logFilePath: null,
    lastActivityAt: Date.now(),
    consecutiveIdleCycles: 0,
    consecutiveReadFailures: 0,
    memberId: agent.id,
    memberName: agent.friendlyName,
    provisional: true,
    stallReported: false,
    thresholdMs: stallThresholdMs,
    onStall: (reason) => {
      stallReason = reason ?? 'stalled';
      // Stall detector already wrote 'unknown' to the statusline before calling here.
      // Our job: clear in-process state so the member can accept new calls.
      // clearedByStall prevents the eventually-resolving finally block from clobbering
      // a new execute_prompt that may have already claimed the member.
      if (!heldByNewerRun()) inFlightAgents.delete(agent.id);
      clearedByStall = true;
      claimGuardActive = false;
      // apra-fleet-6z8.2: a CONFIRMED stall means the remote turn made no
      // progress of any kind for the whole threshold. Clearing bookkeeping
      // alone left that wedged process running indefinitely on the member --
      // burning its LLM session, holding its work folder, and colliding with
      // whatever dispatch takes the member next. Kill the tracked pid too.
      // Best-effort and never awaited: onStall is a fire-and-forget callback
      // from the poll loop, and tryKillPid already swallows its own errors.
      void killOwnProcess().catch(() => {});
      // apra-fleet-3c9.1: killing the remote pid alone left the pending
      // execCommand promise still awaiting its full deadline. Abort it now so
      // the dispatch settles promptly and returns a typed 'stalled' error.
      try { stallAbortController.abort(); } catch { /* best-effort */ }
    },
  });

  const tmpDir = agent.agentType === 'local' ? os.tmpdir() : '/tmp';
  const resolvedWorkFolder = agent.agentType === 'local' ? resolveTilde(agent.workFolder) : agent.workFolder;
  const promptFilePath = agent.agentType === 'local'
    ? path.join(resolvedWorkFolder, promptFileName)
    : `${resolvedWorkFolder}/${promptFileName}`;

  const strategy = getStrategy(agent);
  const cmds = getOsCommands(getAgentOS(agent), getAgentShell(agent));
  const provider = getProvider(agent.llmProvider);
  const killOwnProcess = async (): Promise<void> => {
    if (!heldByNewerRun()) await tryKillPid(agent, strategy, cmds);
  };

  const tiers = provider.modelTiers();
  let resolvedModel = input.model || 'standard';
  // resolvedTier is the tier that actually runs: with member model_tiers, the
  // key that supplied the model (a fallback names the fallback tier, never the
  // request), so the caller can see and price a downgrade.
  let resolvedTier: 'cheap' | 'standard' | 'premium' | undefined;
  const fromMemberTiers = (tier: ModelTier): string => {
    const r = resolveTierForMember(agent, tier, provider);
    resolvedTier = r.tier ?? undefined;
    return r.model;
  };
  if (resolvedModel === 'cheap') {
    resolvedTier = 'cheap';
    resolvedModel = agent.modelTiers
      ? fromMemberTiers('cheap')
      : agent.modelCheap || getModelOverride(provider.name, 'cheap') || tiers.cheap;
  } else if (resolvedModel === 'standard') {
    resolvedTier = 'standard';
    resolvedModel = agent.modelTiers
      ? fromMemberTiers('standard')
      : agent.modelStandard || getModelOverride(provider.name, 'standard') || tiers.standard;
  } else if (resolvedModel === 'premium') {
    resolvedTier = 'premium';
    resolvedModel = agent.modelTiers
      ? fromMemberTiers('premium')
      : agent.modelPremium || getModelOverride(provider.name, 'premium') || tiers.premium;
  } else {
    resolvedModel = tiers[resolvedModel as keyof typeof tiers] ?? resolvedModel;
  }
  resolution.resolved_tier = resolvedTier ?? null;
  resolution.resolved_model = resolvedModel;
  tap.model = resolvedModel;

  const scope = new LogScope('execute_prompt', `[${resolvedModel}] resume=${input.resume} fork=${input.fork} timeout=${input.timeout_s ?? 300}s ${truncateForLog(maskSecrets(input.prompt), getLogPreviewChars())}`, agent);

  // Resume semantics (apra-fleet-eft.78.1). `resume` is boolean | string:
  //  - true   -> best-effort resume of the member's stored last session; a
  //              stale/unknown stored session transparently retries fresh.
  //  - false  -> always a fresh session.
  //  - string -> EXPLICIT session-id resume: resume exactly this id, preferring
  //              it over agent.sessionId. The caller asserts the prompt depends
  //              on that session's context, so an unknown/expired id is a
  //              TERMINAL session_not_found (handled just below) and NO
  //              fresh-session fallback is ever applied (see the retry paths).
  const explicitResumeId = (typeof input.session_id === 'string' && input.session_id.trim().length > 0)
    ? input.session_id.trim()
    : (typeof input.resume === 'string' && input.resume.length > 0 ? input.resume : undefined);
  // Fork semantics (apra-fleet-lmtg.5) mirror resume's SHAPE but BRANCH instead
  // of continuing in place. `fork` is boolean | string:
  //  - true   -> best-effort fork of the member's stored last session; a
  //              stale/unknown stored session logs a warning and falls back to a
  //              plain FRESH session (analogous to resume=true), never a hard error.
  //  - string -> EXPLICIT fork of exactly that source id -- an unknown/expired
  //              source is a TERMINAL session_not_found (like an explicit resume).
  // The mutual-exclusivity guard above only lets fork through with resume at its
  // DEFAULT (true), so fork must SUPERSEDE that default resume here: a fork
  // request forces resuming off so the dispatch mints a fresh distinct output
  // session id instead of continuing the stored one in place.
  // apra-fleet-3swo.42: derived from the SAME normalised forkArg the top-of-
  // function mutual-exclusivity guard computed forkRequested from (no second,
  // independently-trimmed copy of the rule). Deliberately NOT gated on
  // `.length > 0`: an explicit fork string that trims to '' (fork: '' or
  // fork: '   ') must still be an EXPLICIT id -- just an invalid one -- so it
  // takes the explicit-id branch below (terminal session_not_found, no LLM
  // call) instead of being mistaken for the fork===true best-effort path.
  const explicitForkId = typeof forkArg === 'string' ? forkArg : undefined;
  // forkRequested is already computed at the top of executePrompt for the
  // fork/resume mutual-exclusivity guard (apra-fleet-lmtg.4) -- reuse it here.
  const resumeRequested = (input.resume === true || explicitResumeId !== undefined) && !forkRequested;
  const resumeTargetId = explicitResumeId ?? agent.sessionId;
  // An explicit-id resume OR an explicit-id fork must never silently degrade to a
  // fresh session: that is exactly the wrong-context dispatch this feature
  // forbids. resume=true/false and fork=true keep their transparent recovery.
  const allowFreshSessionFallback = explicitResumeId === undefined && explicitForkId === undefined;
  // A DEFAULT resume (resume=true) of a stored session recorded under another
  // server build -- or before builds were stamped -- starts fresh: that
  // session's transcript lists tools/MCP config this build no longer serves,
  // and resuming it can end with no tool run yet a "successful" reply.
  // Explicit-id resumes are the caller's assertion and are left alone.
  const staleBuildSession = input.resume === true && explicitResumeId === undefined && !forkRequested
    && !!agent.sessionId && agent.sessionServerVersion !== serverVersion;
  if (staleBuildSession) {
    logWarn('execute_prompt', `"${agent.friendlyName}": stored session "${agent.sessionId}" was recorded by server build ${agent.sessionServerVersion ?? '(unrecorded, older build)'}, this server is ${serverVersion} -- starting a fresh session instead of resuming it`, agent);
  }
  const resuming = !!(resumeRequested && resumeTargetId && provider.supportsResume()) && !staleBuildSession;
  const isCallerMinted = provider.sessionIdStrategy().type === 'caller-minted';
  const mintedId = isCallerMinted
    ? (resuming ? resumeTargetId! : uuid())
    : (resuming ? resumeTargetId : undefined);

  // Terminal session-not-found gate for explicit-id resumes (apra-fleet-eft.78.1).
  // Checked BEFORE any spawn (writePromptFile / the LLM invocation): if the
  // caller named a session the server has never issued for this member -- and it
  // is not the member's currently-stored session -- there is no context to
  // resume. Reject with a structured session_not_found and make NO LLM call,
  // so an orchestrator can rebuild a self-contained prompt and re-dispatch fresh
  // deliberately, rather than getting a silent blank-session response.
  if (explicitResumeId !== undefined) {
    const resumable = provider.supportsResume()
      && (isKnownSession(agent.id, explicitResumeId) || explicitResumeId === agent.sessionId);
    if (!resumable) {
      scope.abort(`explicit resume rejected -- session "${explicitResumeId}" is unknown/expired (no LLM call)`);
      releaseMember();
      return {
        text: `[FAIL] execute_prompt on "${agent.friendlyName}" rejected -- session "${explicitResumeId}" cannot be resumed (unknown or expired). No LLM call was made. Rebuild the context and re-dispatch with a full, self-contained prompt (resume=false), or resume=true for best-effort recovery.`,
        structuredContent: { isError: true, reason: 'session_not_found', sessionId: explicitResumeId },
      };
    }
  }

  // Fork mode resolution (apra-fleet-lmtg.5). Resolved AFTER the resume gate
  // (the two are mutually exclusive, guarded before member resolution). Fork
  // requires a fork-capable provider; when active it produces a ForkDescriptor
  // that buildAgentPromptCommand (fork-prov lane, apra-fleet-lmtg.2) turns into
  // the provider's own source-seeded, new-session-id fork invocation.
  let forkActive = false;
  let forkSourceId: string | undefined;
  if (forkRequested) {
    // fork requires provider.supportsFork(): a fork request against a provider
    // whose CLI cannot fork is surfaced as a clear TERMINAL error, never
    // silently downgraded to a plain fresh/resume dispatch (the wrong behavior).
    if (!provider.supportsFork?.()) {
      scope.abort(`fork rejected -- provider "${provider.name}" does not support fork-mode dispatch (no LLM call)`);
      releaseMember();
      return {
        text: `[FAIL] execute_prompt on "${agent.friendlyName}" rejected -- provider "${provider.name}" does not support fork-mode dispatch. No LLM call was made. Re-dispatch without fork (resume=true/false), or use a fork-capable provider.`,
        structuredContent: { isError: true, reason: 'fork_unsupported' },
      };
    }
    if (explicitForkId !== undefined) {
      // Terminal source-not-found gate, mirroring the explicit-resume gate: an
      // unknown/expired source id has no context to branch from, so reject
      // BEFORE any spawn with a structured session_not_found and NO LLM call.
      const forkable = isKnownSession(agent.id, explicitForkId) || explicitForkId === agent.sessionId;
      if (!forkable) {
        scope.abort(`explicit fork rejected -- source session "${explicitForkId}" is unknown/expired (no LLM call)`);
        releaseMember();
        return {
          text: `[FAIL] execute_prompt on "${agent.friendlyName}" rejected -- source session "${explicitForkId}" cannot be forked (unknown or expired). No LLM call was made. Rebuild the context and re-dispatch with a full, self-contained prompt (fork=false/resume=false), or fork=true for best-effort branching from the member's stored session.`,
          structuredContent: { isError: true, reason: 'session_not_found', sessionId: explicitForkId },
        };
      }
      forkSourceId = explicitForkId;
      forkActive = true;
    } else {
      // fork === true: best-effort branch from the member's stored last session.
      // A stale/unknown stored session (or none at all) is NOT a hard error --
      // log a warning and fall through to a plain FRESH session, mirroring
      // resume=true's transparent recovery.
      const stored = agent.sessionId;
      if (stored && isKnownSession(agent.id, stored)) {
        forkSourceId = stored;
        forkActive = true;
      } else {
        scope.info(`fork=true: stored session ${stored ? `"${stored}" is stale/unknown` : 'is absent'} -- falling back to a fresh session`);
        forkActive = false;
      }
    }
  }

  // Mint a fresh distinct output session id for the forked conversation (never
  // reuse the source id): mintedId is already a freshly minted uuid here because
  // fork forced resuming off above (see resumeRequested). It IS emitted as an
  // explicit `--session-id` CLI flag in fork mode (see ForkDescriptor.newSessionId
  // and provider.forkFlag) -- the CLI honors a caller-supplied session id even
  // when forking, so we pre-mint and pass it rather than scraping the CLI's own
  // minted id back out of the response afterward. The same id also drives
  // recordKnownSession, the stall-detector log path, and the post-dispatch
  // session bookkeeping below.
  const forkDescriptor = forkActive && forkSourceId
    ? { sourceSessionId: forkSourceId, newSessionId: mintedId ?? uuid() }
    : undefined;

  // Per-session member MCP config (Claude --mcp-config): the dispatched
  // session gets the ?member=<uuid> apra-fleet server whatever the folder or
  // user config says. Path resolved here so every retry (freshOpts spreads
  // promptOpts) carries it; the file is written with the prompt file below,
  // and a failed write clears it (fallback: the session's own MCP config).
  const sessionMcpPath = sessionMcpInjectionAvailable(agent)
    ? sessionMcpConfigPath(agent, resolvedWorkFolder)
    : undefined;

  const promptOpts: Parameters<typeof cmds.buildAgentPromptCommand>[1] = {
    folder: resolvedWorkFolder,
    promptFile: promptFileName,
    sessionId: mintedId,
    resuming,
    unattended: agent.unattended,
    model: resolvedModel,
    tier: resolvedTier,
    maxTurns: input.max_turns,
    inv: scope.getInv(),
    agentName: input.agent,
    fork: forkDescriptor,
    projectId: agyProjectId,
    ...(sessionMcpPath ? { mcpConfigPath: sessionMcpPath } : {}),
    // kb_off: the provider CLI denies the kb_* tools to the session, whichever
    // server answers it (a remote member's own server never sees the hold).
    ...(input.kb_off === true && provider.deniedToolsFlag ? { deniedTools: kbOffDeniedToolNames() } : {}),
  };
  if (input.kb_off === true && !provider.deniedToolsFlag && agent.agentType !== 'local') {
    scope.warn(`kb_off: provider ${provider.name} cannot deny tools per dispatch; this remote member's session still lists the kb_* tools (its kb_* calls show in session_stats)`);
  }

  // apra-fleet issue #390: session log paths live on the MEMBER's machine, under
  // the MEMBER's home directory, joined with the MEMBER's OS convention. Before
  // this, every remote member got a HUB-home path (os.homedir()) joined with the
  // HUB's path convention -- a path that can never exist on the member, which
  // silently disabled stall detection for Claude and manufactured
  // false-positive stall kills for AGY/OpenCode.
  //
  // This resolution is deliberately SYNCHRONOUS (cached probe result, else the
  // member's known login username's default home): the dispatch path must not
  // add a remote round trip, and a wrong guess here can only cost detection
  // fidelity, never cause a kill. The kill-capable directory poll in
  // stall-poller.ts uses the probe-backed async resolver instead.
  const memberPathCtx = getCachedMemberPathContext(agent);

  const activePreSpawnSid = resuming ? resumeTargetId : (isCallerMinted ? mintedId : undefined);
  let resolvedLogPath: string | null = null;
  if (activePreSpawnSid) {
    try {
      resolvedLogPath = resolveSessionLogPath(agent.llmProvider ?? 'claude', activePreSpawnSid, resolvedWorkFolder, memberPathCtx.homeDir, memberPathCtx.targetOs);
    } catch {
      resolvedLogPath = null;
    }
  }
  // GitHub #562: a path built from a local or probed home is authoritative --
  // if it never appears, the agent never started. A username-convention guess
  // is not, and a missing file there stays a warning.
  // Known causes of a transcript landing somewhere else make the path a
  // guess too: a relocated Claude config dir (CLAUDE_CONFIG_DIR, in this
  // process for a local member or in the member's configured env vars), or a
  // local POSIX work folder reached through a symlink (the CLI names the
  // project dir after the physical cwd).
  const claudeConfigRelocated = (agent.llmProvider ?? 'claude') === 'claude' && (
    Object.keys(agent.encryptedEnvVars ?? {}).includes('CLAUDE_CONFIG_DIR')
    || (agent.agentType === 'local' && !!process.env.CLAUDE_CONFIG_DIR)
  );
  let localCwdIsSymlinked = false;
  if (agent.agentType === 'local' && process.platform !== 'win32') {
    try {
      const real = fs.realpathSync(resolvedWorkFolder);
      localCwdIsSymlinked = real.replace(/\/+$/, '') !== path.resolve(resolvedWorkFolder).replace(/\/+$/, '');
    } catch {
      localCwdIsSymlinked = true; // cannot resolve -> not authoritative
    }
  }
  const logPathAuthoritative = (memberPathCtx.source === 'local' || memberPathCtx.source === 'probe')
    && !claudeConfigRelocated && !localCwdIsSymlinked;
  stallDetector.update(agent.id, {
    sessionId: activePreSpawnSid,
    logFilePath: resolvedLogPath,
    provisional: !resolvedLogPath,
    thresholdMs: stallThresholdMs,
    logPathAuthoritative: !!resolvedLogPath && logPathAuthoritative,
  });

  let claudeCmd = cmds.buildAgentPromptCommand(provider, promptOpts);

  // apra-fleet-6z8.1: the per-invocation durable stdout mirror the unix prompt
  // wrapper tees to (see durableOutputPath / buildAgentPromptCommand). A
  // PowerShell Windows member has no such companion tee, so recovery is
  // skipped for it.
  //
  // apra-fleet-7dir.5.4: a Windows member registered as gitbash runs
  // WindowsGitBashCommands, which INHERITS LinuxCommands.buildAgentPromptCommand
  // -- so it has already been teeing its stdout to /tmp/.fleet-out-<inv>.json
  // on every dispatch, with nothing reading it and (because extraPaths was
  // empty) nothing deleting it. Enabling the mirror for gitbash both turns
  // recovery on for that member class and makes the file get cleaned up.
  // This gate and the `unsupported` flag passed to recoverOrphanedDispatch
  // below are ONE decision: recoverOrphanedDispatch short-circuits on
  // `unsupported || !durablePath`, so they must always agree -- hence the
  // single shared predicate.
  //
  // LOCAL agents are deliberately excluded from the flip: orphan recovery
  // exists for a torn-down SSH channel, which a local spawn does not have, and
  // deletePromptFile's local branch would fs.unlinkSync('/tmp/...') through
  // Node on Windows (resolving to C:\tmp), not the MSYS /tmp bash teed to.
  // Non-Windows members (local or remote) keep today's behaviour verbatim.
  const durableMirrorSupported = getAgentOS(agent) !== 'windows'
    || (getAgentShell(agent) === 'gitbash' && agent.agentType !== 'local');
  const durablePath = durableMirrorSupported ? durableOutputPath(scope.getInv()) : undefined;
  // GitHub #563: the shared deadline is anchored at handler entry, not here --
  // setup awaits above (cloud readiness, preflight, provisioning) count.
  const dispatchStartedAt = handlerStartedAt;

  const maxTotalMs = input.max_total_s !== undefined ? input.max_total_s * 1000 : undefined;
  // Time kept back from every attempt's budget for the finally-block prompt
  // file cleanup and the response, so the whole call settles inside
  // max_total_s and well within the client's max_total_s + grace window.
  // Fixed 5s, capped at 10% of a very small max_total_s.
  const cleanupReserveMs = maxTotalMs !== undefined
    ? Math.min(EXECUTE_PROMPT_CLEANUP_RESERVE_MS, Math.floor(maxTotalMs / 10))
    : 0;
  // apra-fleet-25yl.2.1: the exec-level ROLLING (inactivity) deadline handed to
  // strategy.execCommand() is no longer provider-blind. It used to be
  // `timeout_s` for everyone, which is a false kill for the batch-only
  // providers (they emit nothing on this channel until the turn ends) and the
  // only working stall signal for the providers with no pollable transcript.
  // The per-provider answer lives in ONE named place -- ProviderAdapter
  // .execTimeoutSource() -- so a newly added provider must state its own
  // (a compile error if it does not) instead of inheriting a default branch.
  //
  // NOTE: input.timeout_s still reaches the StallDetector as thresholdMs for
  // EVERY provider (see stallThresholdMs above). This decision governs the
  // exec-channel timer only; it must not be used to skip that threading.
  const execTimeoutSource = provider.execTimeoutSource();
  const timeoutMs = execTimeoutSource === 'inactivity_timeout'
    ? (input.timeout_s ?? 300) * 1000
    // 'total_ceiling': mirror max_total_s, which can never bind before the
    // caller's own hard ceiling does (a rolling inactivity window of
    // max_total_s starts at dispatch start and only ever resets later).
    // max_total_s ABSENT: there is no ceiling to mirror, so use a documented
    // never-binds-first constant rather than silently falling back to
    // timeout_s (which is exactly the coupling this change removes). It is
    // deliberately a finite value well inside the int32 range setTimeout
    // accepts -- Infinity or Number.MAX_SAFE_INTEGER would overflow and fire
    // on the next tick, inverting this fix into an instant kill.
    : (maxTotalMs ?? EXEC_TIMER_NEVER_BINDS_MS);

  // apra-fleet-y8q.1: every retry below (dispatch-exception, stale-session,
  // server-overloaded) re-dispatches with a FRESH session but used to reuse the
  // SAME full timeoutMs/maxTotalMs as the original attempt -- so a single
  // dispatch could burn up to ~2x max_total_s server-side (original attempt +
  // one full-budget retry), well past what the client's deriveTimeoutMs()
  // (packages/apra-fleet-client/src/client/api.mjs) budgets for the whole
  // tools/call (max_total_s*1000 + a fixed grace margin). That let the
  // client's hard timeout fire before the server's own retry-and-report path
  // ever got a chance, hiding a clean typed server error behind a raw client
  // transport timeout. Share ONE deadline budget across the original attempt
  // and any single retry: cap a retry's maxTotalMs (and its inactivity
  // timeoutMs, so it can't independently outlast the shared ceiling) to
  // whatever remains of max_total_s since dispatchStartedAt, and skip the
  // retry entirely once that budget is exhausted -- so total wall-clock time
  // for this call never exceeds max_total_s, which is exactly what the client
  // is prepared to wait for. When max_total_s is absent there is no hard
  // ceiling to share, so retries keep their full timeout_s (unchanged,
  // pre-existing behavior).
  function retryBudget(): { timeoutMs: number; maxTotalMs: number | undefined; exhausted: boolean } {
    if (maxTotalMs === undefined) return { timeoutMs, maxTotalMs: undefined, exhausted: false };
    const remaining = Math.max(0, maxTotalMs - cleanupReserveMs - (Date.now() - dispatchStartedAt));
    return { timeoutMs: Math.min(timeoutMs, remaining), maxTotalMs: remaining, exhausted: remaining <= 0 };
  }

  // Agent file validation -- verify named agent exists before any CLI invocation
  if (input.agent) {
    const dirs = provider.agentDirectories(input.agent);
    let agentFound = false;
    if (agent.agentType === 'local') {
      const projPath = path.join(resolvedWorkFolder, dirs.project);
      const userPath = path.join(os.homedir(), dirs.home);
      agentFound = fs.existsSync(projPath) || fs.existsSync(userPath);
      if (!agentFound) {
        releaseMember();
        return {
          text: `execute_prompt: agent "${input.agent}" not found.\n\nExpected at:\n  ${projPath.replace(/\\/g, '/')}\n  ${userPath.replace(/\\/g, '/')}`,
          structuredContent: { isError: true, reason: 'agent_file_not_found', dispatched: false },
        };
      }
    } else {
      // Canonical PM role agents (planner/doer/reviewer/plan-reviewer/...) are
      // already guaranteed present in ~/dirs.home by
      // ensureAgentFilesProvisioned() above (ln ~576, which ran provisionAgents()
      // for this exact member earlier in this same call) -- trust that instead
      // of re-probing the remote here. This also SIDESTEPS the bug this check
      // used to have: the old code hand-rolled a POSIX-only
      // `test -f ... || test -f ...` command run via strategy.execCommand(),
      // which throws a PowerShell parser error (not a POSIX shell) on every
      // Windows remote -- a nonzero exit that this check misread as "agent not
      // found" even when the file genuinely existed (apra-fleet P0 bug, fleet-
      // sprint via a Windows remote member always failed plan-review with
      // "agent 'plan-reviewer' not found").
      const canonicalRelPath = installedAgentRelPath(provider.name, `${input.agent}.md`);
      agentFound = remoteAgentsDir(provider.name) !== null
        && loadCanonicalAgentSet(provider.name).some((f) => f.relPath === canonicalRelPath);

      if (!agentFound) {
        // Not part of the canonical PM set (e.g. a project-local custom
        // agent) -- fall back to a REAL existence probe, built platform-aware
        // via this repo's own getOsCommands() abstraction (src/os/*.ts,
        // already used the same way by list-members.ts/member-detail.ts for
        // credential-file checks) instead of a single hardcoded shell dialect.
        const cmds = getOsCommands(getAgentOS(agent), getAgentShell(agent));
        const projPath = `${resolvedWorkFolder}/${dirs.project}`;
        const userPath = `~/${dirs.home}`;
        const [projResult, userResult] = await Promise.all([
          strategy.execCommand(cmds.credentialFileCheck(projPath), 10000),
          strategy.execCommand(cmds.credentialFileCheck(userPath), 10000),
        ]);
        agentFound = projResult.stdout.includes('found') || userResult.stdout.includes('found');
      }

      if (!agentFound) {
        releaseMember();
        return {
          text: `execute_prompt: agent "${input.agent}" not found on "${agent.friendlyName}".\n\nExpected at:\n  ${resolvedWorkFolder}/${dirs.project}\n  ~/${dirs.home}`,
          structuredContent: { isError: true, reason: 'agent_file_not_found', dispatched: false },
        };
      }
    }
  }

  // Context-headroom admission control (apra-fleet-eft.81.1): a declared
  // demand is checked against this session's remaining headroom BEFORE any
  // CLI is spawned. No declared demand (both fields omitted) means this
  // block is skipped entirely -- pre-existing behavior is unchanged.
  const contextDemand = resolveExpectedDemand(input.expected_context_tokens, input.context_size);
  let contextWarning: ExecutePromptStructured['contextWarning'];
  if (contextDemand !== undefined) {
    const admission = checkContextAdmission({
      provider: provider.name,
      resolvedModel,
      sessionId: mintedId,
      demand: contextDemand,
    });
    if (!admission.allowed) {
      scope.abort(`insufficient context headroom: demand=${admission.detail.demand} headroom=${admission.detail.headroom} window=${admission.detail.window}`);
      releaseMember();
      return {
        text: `[FAIL] execute_prompt on "${agent.friendlyName}" rejected -- insufficient context headroom (demand=${admission.detail.demand}, headroom=${admission.detail.headroom}, window=${admission.detail.window}). Start a fresh session, shrink the task, or split it.`,
        structuredContent: { isError: true, reason: 'insufficient_context_headroom', detail: admission.detail },
      };
    }
    if (admission.warning) {
      contextWarning = { message: admission.warning, detail: admission.detail };
    }
  }

  // Usage/budget admission (apra-fleet-eft.80.2): when a budget is configured
  // for this member (or its workspace), a hard-threshold crossing rejects the
  // NEW dispatch BEFORE any LLM is spawned -- never killing an in-flight call.
  // No configured budget (the common case) means resolveBudgetScope returns
  // undefined and this block is skipped entirely -- behavior is unchanged.
  const budgetScope = resolveBudgetScope([agent.id, workspaceId]);
  if (budgetScope) {
    const preBudget = await evaluateBudget({ scope: budgetScope, agent, provider });
    if (preBudget?.exhausted) {
      scope.abort(`budget exhausted: scope=${budgetScope} spent=${preBudget.block.spent} budget=${preBudget.block.budget} source=${preBudget.block.source}`);
      releaseMember();
      return {
        text: `[FAIL] execute_prompt on "${agent.friendlyName}" rejected -- budget exhausted (scope=${budgetScope}, spent=${preBudget.block.spent}, budget=${preBudget.block.budget} ${preBudget.block.unit}, source=${preBudget.block.source}). No LLM call was made; raise or reset the budget to resume.`,
        structuredContent: { isError: true, reason: 'budget_exhausted', budgetUsage: preBudget.block },
      };
    }
  }

  // Stage the first attempt's credential file BEFORE touching the member
  // (kill, prompt write, dispatch). A delivery failure (relay member, SFTP
  // subsystem disabled) is deterministic: a typed failure, never retried.
  const stagedEnvPaths: string[] = [];
  /** Per-dispatch session MCP config files to remove with the prompt file. */
  const sessionMcpCleanup: string[] = [];
  // The settings file that keeps the work folder from choosing where Claude
  // sends its sign-in. One file serves every attempt: retries spread promptOpts.
  // Each command it takes is bounded by what is left of max_total_s, and a
  // cancel or a stall ends it.
  const launchExec = (cmd: string, t = 30_000) => {
    const cap = Math.max(1, Math.min(t, retryBudget().maxTotalMs ?? t));
    const signal = callerCancel ? AbortSignal.any([callerCancel, stallAbortController.signal]) : stallAbortController.signal;
    return strategy.execCommand(cmd, cap, cap, undefined, signal);
  };
  if (provider.launchSettingsFlag) {
    let launch: Awaited<ReturnType<typeof prepareLaunchSettings>>;
    try {
      launch = await prepareLaunchSettings(agent, resolvedWorkFolder, launchExec);
    } catch (err) {
      refuseIfEnded();
      if (!retryBudget().exhausted) throw err;
      scope.abort('max_total_s ran out before the launch (no LLM call)');
      releaseMember();
      return {
        text: `[FAIL] execute_prompt on "${agent.friendlyName}" exceeded max_total_s (${input.max_total_s}s) while its launch settings were being prepared. No LLM call was made.`,
        structuredContent: { isError: true, reason: 'max_total_time', dispatched: false },
      };
    }
    if (!launch.ok) {
      scope.abort(`${launch.reason} (no LLM call)`);
      releaseMember();
      return {
        text: `[FAIL] execute_prompt on "${agent.friendlyName}" rejected -- ${launch.message} No LLM call was made.`,
        structuredContent: { isError: true, reason: launch.reason },
      };
    }
    promptOpts.settingsPath = launch.path;
    if (launch.path) stagedEnvPaths.push(launch.path);
    if (launch.undelivered?.length) scope.warn(`launch settings without ${launch.undelivered.join(', ')}: the member has no file channel for a value that may be a secret; the work folder does not set them`);
    claudeCmd = cmds.buildAgentPromptCommand(provider, promptOpts);
  }
  const dropLaunchSettings = () => removeLaunchSettings(agent, promptOpts.settingsPath, (cmd, t) => strategy.execCommand(cmd, t));
  let preStaged: StagedAuthEnv | undefined;
  try {
    preStaged = await stageAuthEnv(agent);
  } catch (err) {
    await dropLaunchSettings();
    if (!(err instanceof SecretDeliveryError)) throw err;
    scope.abort(`secret delivery unavailable (no LLM call)`);
    releaseMember();
    return {
      text: `[FAIL] execute_prompt on "${agent.friendlyName}" rejected -- ${err.message} No LLM call was made.`,
      structuredContent: { isError: true, reason: 'secret_delivery_unavailable' },
    };
  }
  if (preStaged.path) stagedEnvPaths.push(preStaged.path);
  // A git sign-in whose token came from a live secret is written again when it is due
  // (a failure is logged and carried as a warning on the result), and kept fresh by a
  // timer while this dispatch runs.
  for (const line of await renewLiveVcsSignIns(agent)) {
    (resolution.warnings ??= []).push(line.replace(/^\[WARN\] /, ''));
  }
  const endLiveVcs = beginLiveVcsDispatch(agent.id);

  try {
    refuseIfEnded();
    // Kill any leftover session from a previous (possibly zombie) execute_prompt call
    await tryKillPid(agent, strategy, cmds);
    // Tree-kill outcomes reported on this dispatch's result are only its own
    // (apra-fleet-lqdz.9): drop that leftover kill's and any earlier ones.
    clearTreeKills(agent.id);

    // Again after the await: the prompt file is shared with a newer run.
    refuseIfEnded();
    // Write the rendered prompt (with substitutions applied) to the prompt file before execution
    await writePromptFile(agent, strategy, promptFilePath, renderedPrompt);
  } catch (err) {
    if (preStaged.path) await removeMemberSecretFile(agent, preStaged.path);
    await dropLaunchSettings();
    if (err instanceof LaunchRefusedError) scope.abort(err.message);
    throw err;
  }
  if (sessionMcpPath) {
    const memberExec = (cmd: string, t?: number) => strategy.execCommand(cmd, t);
    // Non-deferral of the member's kb_*/code_* tools (Claude: alwaysLoad in
    // the session config). When it cannot be applied the config is still
    // attached, the tools stay deferred, and the cause is logged.
    const loadPolicy = await resolveSessionMcpAlwaysLoad(
      agent,
      provider.mcpAlwaysLoadMinVersion?.(),
      cmds.agentVersion(provider),
      memberExec,
    );
    if (loadPolicy.warning) scope.warn(`session MCP config: ${loadPolicy.warning}`);
    const wrote = await writeSessionMcpConfig(agent, sessionMcpPath, memberExec, { alwaysLoad: loadPolicy.alwaysLoad });
    if (wrote.ok) {
      if (sessionMcpConfigIsPerDispatch(agent)) sessionMcpCleanup.push(sessionMcpPath);
    } else {
      // Fallback, never zero: dispatch without the flag; the session then
      // uses the per-folder / user-scope apra-fleet entry it would have had.
      scope.warn(`session MCP config not written (${wrote.detail}); dispatching without --mcp-config`);
      delete promptOpts.mcpConfigPath;
      claudeCmd = cmds.buildAgentPromptCommand(provider, promptOpts);
      if (sessionMcpConfigIsPerDispatch(agent)) sessionMcpCleanup.push(sessionMcpPath);
    }
  }

  // apra-fleet-6z8.1: remembered for the lease-of-life gate below -- the pid
  // outlives the SSH channel that reported it, and is the only way to tell a
  // fabricated "exit 0 / empty" close apart from a real one.
  let capturedPid: number | undefined;
  const onPidCaptured = (pid: number) => {
    capturedPid = pid;
    scope.info(`pid=${pid}`);
    // Before the stop check: a process that is about to be killed is recorded too.
    noteDispatchPid(agent.id, dispatchSprintId, pid);
    // A stop, cancel or stall that arrived after the launch but before this pid
    // was known found nothing to kill. Kill this pid: the stored one may be a
    // newer run's, and so may the stall entry.
    if (running.stopped || callerCancel?.aborted || clearedByStall || !holdsMember()) {
      running.latePid = pid;
      void killMemberPid(agent, strategy, cmds, pid).catch(() => {});
      return;
    }
    setStoredPid(agent.id, pid);
    if (mintedId) {
      let logPath: string | null = null;
      try {
        logPath = resolveSessionLogPath(agent.llmProvider ?? 'claude', mintedId, resolvedWorkFolder, memberPathCtx.homeDir, memberPathCtx.targetOs);
      } catch {
        logPath = null;
      }
      stallDetector.update(agent.id, {
        sessionId: mintedId,
        logFilePath: logPath,
        provisional: !logPath,
        thresholdMs: stallThresholdMs,
        logPathAuthoritative: !!logPath && logPathAuthoritative,
      });
    }
  };

  // An explicit client cancel (notifications/cancelled, e.g. Esc) stops the
  // dispatch. A caller that went away without cancelling (its MCP session was
  // closed or evicted -- the SDK aborts extra.signal for that too) does NOT:
  // the turn runs on, still bounded by the stall detector, timeout_s /
  // max_total_s and stop_prompt, and its outcome is kept for member_detail.
  const caller = watchCaller(extra, {
    onCancel: (reason) => {
      scope.warn(`cancelled (${reason}) -- stopping the dispatch`);
      killOwnProcess().catch(() => {});
    },
    onDisconnect: () => {
      scope.warn('MCP client disconnected -- the dispatch continues on the member');
      markDetached(agent.id, 'execute_prompt', scope.getInv(), forkDescriptor ? undefined : mintedId);
    },
  });
  const cancelSignal = caller.signal;

  // apra-fleet-3c9.1: the signal handed to execCommand fires on EITHER an
  // explicit client cancel OR a confirmed stall (stallAbortController).
  // Merging them means a stall aborts the pending dispatch exactly as a client
  // cancel would, while a live (non-stalled) dispatch -- whose controller is
  // never aborted -- is left completely untouched. A caller disconnect is in
  // neither, so it never aborts the dispatch.
  const dispatchSignal = cancelSignal
    ? AbortSignal.any([cancelSignal, stallAbortController.signal])
    : stallAbortController.signal;

  // GitHub #563 review: when the inactivity window is as long as the attempt's
  // remaining max_total_s budget (timeout_s >= max_total_s -- every
  // fleet-sprint dispatch, and Claude's total-ceiling mode), both timers come
  // due together and the inactivity one, armed first, wins the tie. That
  // kill IS the max_total_s ceiling, so it is classified as max_total_time.
  let lastAttempt: { timeoutMs: number; maxTotalMs: number | undefined } | undefined;
  // An internal retry in a fresh session: never for an explicit resume or fork,
  // never after stop_prompt.
  const mayRetryFresh = (): boolean => allowFreshSessionFallback && !running.stopped;
  // Stored auth env vars reach the CLI through a per-attempt owner-only file
  // the command loads and deletes (stageAuthEnv) -- never as inline values in
  // the command line, which would sit in the member shell's argv (readable
  // via ps) for the whole dispatch. Each attempt stages its own file because
  // the prefix deletes it once loaded; any file a failed attempt left behind
  // is removed with the prompt file at the end.
  // The first attempt uses the file staged before dispatch (preStaged).
  // The session whose saved cost total the last dispatched invocation started
  // from: the resumed session (or a fork's source) for the original command,
  // nothing for every fresh-session retry. Read by parseDispatch below.
  // Compared against the UNPREFIXED cmd: the auth-env prefix is added here,
  // per attempt, so it never affects the resume-cost-delta decision.
  let lastAttemptContinues: string | undefined;
  // sessionId: the id this attempt's command line names. Every retry mints a
  // new one, so it must be passed with the command, never read from mintedId.
  const dispatchAttempt = async (cmd: string, sessionId: string | undefined, attemptTimeoutMs: number, attemptMaxTotalMs: number | undefined) => {
    refuseIfEnded();
    let staged = preStaged;
    preStaged = undefined;
    if (!staged) {
      staged = await stageAuthEnv(agent);
      if (staged.path) stagedEnvPaths.push(staged.path);
    }
    // Again after the await. Nothing may be awaited from here to the launch,
    // and only a real launch may be recorded as the latest attempt.
    refuseIfEnded();
    track.agent = agent;
    lastAttempt = { timeoutMs: attemptTimeoutMs, maxTotalMs: attemptMaxTotalMs };
    lastAttemptContinues = cmd === claudeCmd
      ? (forkDescriptor ? forkDescriptor.sourceSessionId : (resuming ? resumeTargetId : undefined))
      : undefined;
    tap.attempt = { agent, providerName: provider.name, sessionId };
    // The member's git credential helpers reach every git the LLM session
    // starts through the dispatch environment (src/services/vcs-git-env.ts).
    const { prefix } = staged;
    // Read again: the sign-in may have been revoked while the renewal waited for its helper.
    return maskStoredEnv(agent, () => strategy.execCommand(vcsGitEnvPrefix(getAgent(agent.id) ?? agent) + prefix + cmd, attemptTimeoutMs, attemptMaxTotalMs, onPidCaptured, dispatchSignal, { llmDispatch: true }));
  };
  const isMaxTotalKill = (err: unknown): boolean => {
    const msg = (err as { message?: unknown })?.message;
    if (maxTotalMs === undefined || typeof msg !== 'string') return false;
    if (/exceeded max total time/i.test(msg)) return true;
    return /of inactivity/i.test(msg) && lastAttempt?.maxTotalMs !== undefined
      && lastAttempt.timeoutMs >= lastAttempt.maxTotalMs;
  };

  // Mark agent as busy in statusline
  writeStatusline(new Map([[agent.id, 'busy']]));

  let _epExitCode: number | 'error' = 'error';
  let _epError: string | undefined;
  let _epUsage: TokenUsage | undefined;
  let _epOffline = false;
  // The id the first command line names (retries mint their own). A provider
  // that creates its own ids is only given one when it resumes, and Codex and
  // Copilot continue "the last session" without naming it: then the id is not
  // known to be the session that ran.
  const commandSessionId = isCallerMinted
    ? (forkDescriptor?.newSessionId ?? mintedId)
    : (mintedId && provider.resumeFlag(mintedId, true).includes(mintedId) ? mintedId : undefined);
  // GitHub #563: the typed result for a dispatch that ran out of max_total_s
  // (measured from handler entry), so callers never see a raw transport timeout.
  // dispatched=false: the budget ran out before anything was sent to the
  // member, so callers can skip publishing work that cannot exist.
  const maxTotalTimeResult = (dispatched = true): ExecutePromptResult => ({
    text: dispatched
      ? `[FAIL] execute_prompt on "${agent.friendlyName}" exceeded max_total_s (${input.max_total_s}s, measured from the call, including setup) -- the dispatch was stopped.`
      : `[FAIL] execute_prompt on "${agent.friendlyName}" exceeded max_total_s (${input.max_total_s}s, measured from the call) during setup -- nothing was dispatched.`,
    structuredContent: { isError: true, reason: 'max_total_time', ...(dispatched ? {} : { dispatched: false as const }) },
  });
  // apra-fleet-6a7.1: gates the exit-0/empty-stdout workspace_not_trusted
  // self-heal-and-retry below to exactly one attempt per call, mirroring
  // runGitStep's authHealAttempted shape (fleet-sprint/runner.js:616) -- a
  // repeat trust failure after the heal is terminal, never looped.
  let trustHealAttempted = false;
  // apra-fleet-hzeb.2: a provider usage/quota limit (e.g. Claude's 429) can
  // never be cured by a fresh session, so it must short-circuit the
  // stale-session and server-overloaded retries below rather than burning the
  // shared retryBudget() waiting out a window that is already known. Checked
  // immediately after EVERY provider.parseResponse(result) call in the
  // dispatch path (initial dispatch, stale-session retry, overloaded retry,
  // orphan recovery, trust-heal retry) -- and regardless of result.code,
  // since a 0-exit result event whose text carries the limit message must not
  // be returned as a success response either.
  // The member's OS reaches the parser (agy's permission-denial hint differs on Windows).
  // unattended + model let the provider tell which permission mode the
  // session ran in (Claude: a denial in auto mode is never healable).
  const parseCtx = { agentOs: agent.os, unattended: agent.unattended, model: resolvedModel };
  // Session-id assertion: the returned id must match the one we minted/resumed.
  // apra-fleet-lmtg.5: a fork now gets the SAME assertion as any other
  // caller-minted session. mintedId is explicitly passed to the CLI as
  // --session-id even in fork mode (provider.forkFlag/buildForkFlag), and the
  // CLI honors it -- so it is no longer a placeholder the CLI silently
  // discards, and a genuine mismatch is a real signal worth catching rather
  // than something to exempt. Shared by the success path and the
  // permission_denied early return so the two cannot drift apart.
  const sessionExpectation = (p: ParsedResponse): { expectedSid: string | undefined; isMismatch: boolean } => {
    const expectedSid = resuming ? resumeTargetId : (isCallerMinted ? mintedId : undefined);
    return { expectedSid, isMismatch: !!(expectedSid && p.sessionId && p.sessionId !== expectedSid) };
  };
  // A mismatch on an EXPLICIT resume/fork with no fresh-session fallback is
  // terminal: the caller asked for that exact session and did not get it.
  const mismatchIsTerminal = (): boolean =>
    !allowFreshSessionFallback && (explicitResumeId !== undefined || explicitForkId !== undefined);
  // The terminal session_not_found failure for such a mismatch, with the
  // returned session's usage still recorded. `extra` rides on structuredContent
  // (the permission_denied path attaches its denial).
  const terminalMismatchFailure = async (p: ParsedResponse, expectedSid: string | undefined, extra: Record<string, unknown> = {}): Promise<ExecutePromptResult> => {
    clearStoredPidIf(agent.id, capturedPid);
    if (p.sessionId) {
      recordKnownSession(agent.id, p.sessionId);
    }
    if (p.usage) {
      const prev = agent.tokenUsage ?? { input: 0, output: 0 };
      updateAgent(agent.id, {
        tokenUsage: {
          input: prev.input + p.usage.input_tokens,
          output: prev.output + p.usage.output_tokens,
        },
      });
      recordSessionUsage(p.sessionId ?? expectedSid, p.usage);
      if (budgetScope) {
        await recordAndEvaluate({ scope: budgetScope, agent, provider, tier: resolvedTier, usage: p.usage, model: resolution.model_fallback?.fallbackModel });
      }
    }
    return {
      text: `[FAIL] execute_prompt on "${agent.friendlyName}" failed -- resumed session mismatch. Expected session "${expectedSid}", but provider returned "${p.sessionId}". To continue the session that ran, call execute_prompt with resume: "${p.sessionId}".`,
      structuredContent: {
        isError: true,
        reason: 'session_not_found',
        sessionId: expectedSid,
        returnedSessionId: p.sessionId,
        ...(p.usage ? { usage: toStructuredUsage(p.usage) } : {}),
        ...extra,
      },
    };
  };
  // apra-fleet-eft.78.1: mark the session this dispatch actually landed on as
  // known/resumable for this member (so a later explicit-id resume of it passes
  // the terminal session_not_found gate), and hand the stall detector the
  // session's real log path.
  const recordLandedSession = (finalSid: string | undefined): void => {
    if (!finalSid) return;
    recordKnownSession(agent.id, finalSid);
    let postLogPath: string | null = null;
    try {
      postLogPath = resolveSessionLogPath(agent.llmProvider ?? 'claude', finalSid, resolvedWorkFolder, memberPathCtx.homeDir, memberPathCtx.targetOs);
    } catch {
      postLogPath = null;
    }
    if (!heldByNewerRun()) stallDetector.update(agent.id, {
      sessionId: finalSid,
      logFilePath: postLogPath,
      provisional: !postLogPath,
      thresholdMs: stallThresholdMs,
      logPathAuthoritative: !!postLogPath && logPathAuthoritative,
    });
  };
  // The session/usage/budget/PID bookkeeping a dispatch that RAN gets, for an
  // early return that is not the success path (permission_denied): the
  // member's stored session advances (a mismatched id is not persisted, as on
  // the success path) so a later resume continues this turn, the stall
  // detector learns the landed session, the spend reaches the member total,
  // the session total and the budget, and the stored PID is cleared. Same
  // order and side effects as the success path.
  const recordDispatchBookkeeping = async (p: ParsedResponse, expectation = sessionExpectation(p)): Promise<void> => {
    const { expectedSid, isMismatch } = expectation;
    if (isMismatch) touchAgent(agent.id, undefined);
    else touchAgent(agent.id, p.sessionId ?? expectedSid);
    recordLandedSession(p.sessionId ?? expectedSid);
    clearStoredPidIf(agent.id, capturedPid);
    if (p.usage) {
      const prev = agent.tokenUsage ?? { input: 0, output: 0 };
      updateAgent(agent.id, {
        tokenUsage: { input: prev.input + p.usage.input_tokens, output: prev.output + p.usage.output_tokens },
      });
      recordSessionUsage(p.sessionId ?? mintedId, p.usage);
      if (budgetScope) await recordAndEvaluate({ scope: budgetScope, agent, provider, tier: resolvedTier, usage: p.usage, model: resolution.model_fallback?.fallbackModel });
    }
  };
  // Every provider.parseResponse in the dispatch path goes through this, so
  // a provider-reported cumulative session cost (Claude total_cost_usd) is
  // turned into THIS dispatch's cost exactly once per invocation, on every
  // path (success and failure alike), and the session's baseline advances.
  // The per-dispatch figure rides on usage.cost_usd; when the baseline of a
  // continued session is unknown it is left off and cost consumers price the
  // token counts instead.
  const parseDispatch = (r: SSHExecResult): ParsedResponse => {
    const p = provider.parseResponse(r, parseCtx);
    if (p.sessionId && tap.attempt) tap.attempt.sessionId = p.sessionId;
    if (p.reportedModel) tap.reportedModel = p.reportedModel;
    if (typeof p.sessionCostUsd === 'number') {
      const landedOn = p.sessionId ?? (lastAttemptContinues && !forkDescriptor ? lastAttemptContinues : undefined);
      const cost = dispatchCostFromCumulative(p.sessionCostUsd, landedOn, lastAttemptContinues);
      if (cost !== undefined && p.usage) p.usage = { ...p.usage, cost_usd: cost };
    }
    return p;
  };
  const checkUsageLimit = (r: SSHExecResult, p: ParsedResponse): ExecutePromptResult | null => {
    const signal = provider.detectUsageLimit(r, p);
    if (!signal) return null;
    // Accurate finally-block exit logging (scope.fail, not scope.abort) even
    // when this fires on the very first parse, before the shared
    // `_epExitCode = result.code` assignment below would otherwise run.
    _epExitCode = r.code;
    scope.info(`usage limit detected -- resumes ~${signal.resumeAt} (${signal.resumeAtSource})`);
    // Session bookkeeping mirrors the max_turns path: record/touch the
    // session id when present so fleet-sprint can resume the SAME session
    // after the pause instead of starting a fresh one that has lost context.
    if (p.sessionId) {
      recordKnownSession(agent.id, p.sessionId);
      touchAgent(agent.id, p.sessionId);
    }
    return {
      text: `[FAIL] execute_prompt on "${agent.friendlyName}" hit a provider usage limit (resumes ~${signal.resumeAt}, ${signal.resumeAtSource}): ${signal.message}`,
      structuredContent: {
        isError: true,
        reason: 'usage_limit',
        usageLimit: signal,
        ...(p.sessionId ? { sessionId: p.sessionId } : {}),
        ...(p.usage ? { usage: toStructuredUsage(p.usage) } : {}),
      },
    };
  };
  claimGuardActive = false;
  try {
    let result;
    // GitHub #563: the FIRST attempt is capped by the same shared budget as
    // any retry (max_total_s since handler entry, minus the cleanup reserve),
    // not handed a fresh full max_total_s after setup already spent some.
    const firstBudget = retryBudget();
    if (firstBudget.exhausted) {
      _epExitCode = 'error';
      _epError = 'max_total_s exhausted before dispatch';
      return maxTotalTimeResult(false);
    }
    try {
      result = await dispatchAttempt(claudeCmd, commandSessionId, firstBudget.timeoutMs, firstBudget.maxTotalMs);
    } catch (dispatchErr: any) {
      // apra-fleet-02s.1: a genuine command-execution exception (e.g. an
      // inactivity timeout, or any other error strategy.execCommand throws)
      // used to be unconditionally unretried here -- it bypasses both retry
      // mechanisms below, since those only fire on a non-throwing nonzero
      // exit, never on a thrown exception. Retry once with a fresh session
      // before giving up, mirroring the stale-session/server-overloaded
      // retries' bounded, single-attempt shape. Skip the retry if the client
      // itself cancelled the request -- there is nothing to recover from a
      // deliberate cancellation.
      if (cancelSignal?.aborted) throw dispatchErr;
      // apra-fleet-3c9.1: a stall-triggered abort is terminal. onStall already
      // killed the remote process and its session is gone, so retrying in a
      // fresh session would just re-dispatch onto a member we just tore down.
      // Let the exception surface to the outer catch, which classifies it as a
      // typed 'stalled' error instead of retrying or hanging.
      if (stallAbortController.signal.aborted) throw dispatchErr;
      // apra-fleet-eft.78.1: an explicit-id resume must NOT retry in a fresh
      // session (that would run a context-dependent delta prompt with no
      // context). Let the exception surface as dispatch_failed instead.
      if (!mayRetryFresh()) throw dispatchErr;
      // apra-fleet-y8q.1: no budget left to share with a retry (the original
      // attempt already consumed the whole max_total_s) -- retrying here would
      // just re-burn a fresh full budget past what the client is waiting for.
      // Let the original exception surface instead of retrying blind.
      // An attempt that its limit ended is never retried, whatever the clock
      // says: a timer can fire while Date.now() is still 1 ms short of it.
      const budget = retryBudget();
      if (budget.exhausted || isMaxTotalKill(dispatchErr)) throw dispatchErr;
      scope.info(`[${resolvedModel}] retrying -- dispatch exception: ${dispatchErr.message}`);
      await killOwnProcess();
      const freshOpts = { ...promptOpts, sessionId: isCallerMinted ? uuid() : undefined, resuming: false, fork: undefined };
      const retryCmd = cmds.buildAgentPromptCommand(provider, freshOpts);
      result = await dispatchAttempt(retryCmd, freshOpts.sessionId, budget.timeoutMs, budget.maxTotalMs);
    }
    let parsed = parseDispatch(result);
    if (parsed.usage) _epUsage = parsed.usage;
    {
      const usageLimitResult = checkUsageLimit(result, parsed);
      if (usageLimitResult) return usageLimitResult;
    }

    // The provider CLI refused the model before running any turn (a provider
    // whose refusal would otherwise parse as a reply implements
    // detectInvalidModel). Retry ONCE on the first model the CLI lists, in the
    // same session (no turn ran, so nothing is lost), and report the swap
    // loudly; never hand the refusal back as a success. Checked before the
    // stale-session/overload retries so they never repeat the refused model.
    const rejection = provider.detectInvalidModel?.(result, parsed) ?? null;
    if (rejection) {
      const rejectedModel = resolvedModel;
      const fixHint = resolution.resolved_tier === null
        ? 'the model passed to execute_prompt, or the member\'s model_tiers with update_member'
        : agent.modelTiers
          ? 'the member\'s model_tiers with update_member'
          : 'the member\'s model_tiers with update_member (it has none, so the server\'s tier defaults or config overrides chose this model)';
      // The listing shares the call's time budget: skipped once it is spent,
      // and never allowed to outlast what remains of it.
      const listBudget = retryBudget();
      const catalog = listBudget.exhausted
        ? null
        : await listProviderModels(agent, provider, undefined, { cache: true, timeoutMs: listBudget.maxTotalMs });
      const fallback = pickFallbackModel(rejectedModel, rejection, catalog);
      const invalidModelFailure = (exitCode: number, why: string, lastRejection: InvalidModelRejection, tried?: string): ExecutePromptResult => {
        const available = describeAvailableModels(lastRejection, catalog);
        _epExitCode = exitCode;
        _epError = `invalid model: ${rejectedModel}`;
        logWarn('execute_prompt', `"${agent.friendlyName}": the ${provider.name} CLI rejected model "${rejectedModel}"${tried ? ` and the fallback "${tried}"` : ''} -- ${why}`, agent);
        return {
          text: `[FAIL] execute_prompt on "${agent.friendlyName}": the ${provider.name} CLI does not accept model "${rejectedModel}"${tried ? `, nor the fallback "${tried}"` : ''} (${why}). Update ${fixHint}.\n`
            + (available.length ? `Valid models:\n${available.map(m => `  - ${m}`).join('\n')}\n` : '')
            + `${provider.name} said: ${lastRejection.message}`,
          structuredContent: {
            isError: true,
            reason: 'invalid_model',
            requestedModel: rejectedModel,
            ...(tried ? { fallbackModel: tried } : {}),
            availableModels: available,
          },
        };
      };
      if (listBudget.exhausted) return invalidModelFailure(result.code, 'no time budget left to retry', rejection);
      if (!fallback) {
        const listCmd = provider.listModelsArgs ? provider.cliCommand(provider.listModelsArgs()) : 'the model listing';
        return invalidModelFailure(result.code, catalog ? 'no other model is listed' : `"${listCmd}" could not be run to find another`, rejection);
      }
      const budget = retryBudget();
      if (budget.exhausted) return invalidModelFailure(result.code, 'no time budget left to retry', rejection);
      scope.info(`[${rejectedModel}] retrying -- model rejected by the CLI, falling back to ${fallback}`);
      await killOwnProcess();
      promptOpts.model = fallback;
      resolvedModel = fallback;
      parseCtx.model = fallback;
      // Stamped BEFORE the retry runs: a typed failure that ends it (the
      // max_total_s ceiling killing the retry) still names the fallback as the
      // model that ran and carries the warning. Undone if the fallback is
      // refused too, since then it never ran.
      const refusedResolvedModel = resolution.resolved_model;
      const refusedTapModel = tap.model;
      resolution.resolved_model = fallback;
      tap.model = fallback;
      resolution.model_fallback = {
        requestedModel: rejectedModel,
        fallbackModel: fallback,
        message: `Model "${rejectedModel}" is not accepted by the ${provider.name} CLI on "${agent.friendlyName}"; this dispatch ran on "${fallback}" (the first model the CLI lists) instead. Update ${fixHint}.`,
      };
      const undoFallbackStamp = () => {
        resolution.resolved_model = refusedResolvedModel;
        tap.model = refusedTapModel;
        delete resolution.model_fallback;
      };
      try {
        result = await dispatchAttempt(cmds.buildAgentPromptCommand(provider, promptOpts), commandSessionId, budget.timeoutMs, budget.maxTotalMs);
      } catch (err) {
        if (err instanceof LaunchRefusedError) undoFallbackStamp();
        throw err;
      }
      parsed = parseDispatch(result);
      if (parsed.usage) _epUsage = parsed.usage;
      const retryRejection = provider.detectInvalidModel?.(result, parsed) ?? null;
      if (retryRejection) {
        undoFallbackStamp();
        forgetProviderModels(agent, provider);
        return invalidModelFailure(result.code, 'the fallback was rejected too', retryRejection, fallback);
      }
      // The fallback ran: every result from here on (success, or a later
      // typed failure) names it as the model that ran and carries the warning
      // (stamped by executePrompt from `resolution`).
      logWarn('execute_prompt', resolution.model_fallback.message, agent);
      const usageLimitResult = checkUsageLimit(result, parsed);
      if (usageLimitResult) return usageLimitResult;
    }

    // apra-fleet-eft.40.3: workspace-not-trusted degrades composed permissions
    // (project-scoped allow entries silently dropped) without killing the CLI process --
    // from there, unattended -p cannot auto-approve or prompt, so tools get denied and
    // the turn eventually fails. Blindly falling through to the stale-session /
    // server-overloaded retries below just repeats the same degraded dispatch against a
    // workspace that is still untrusted, and can walk into eft.28's dead-session hang.
    // Classify and fail fast here, before either retry path, naming
    // ensureWorkspaceTrusted (apra-fleet-eft.40.1/40.2) as the remediation.
    if (result.code !== 0 && provider.classifyError(result.stderr || result.stdout) === 'workspace_not_trusted') {
      return {
        text: `[FAIL] ${workspaceNotTrustedAdvice(agent.friendlyName)}\n${result.stderr || result.stdout}`,
        // A typed failure keeps its own reason; an incidental refusal rides along.
        structuredContent: { isError: true, reason: 'workspace_not_trusted', ...(parsed.permissionDenial ? { permissionDenied: parsed.permissionDenial } : {}) },
      };
    }

    // Stale session retry -- fresh session ID, no resume. apra-fleet-eft.78.1:
    // ONLY the best-effort resume=true mode gets this transparent retry-fresh
    // recovery. An explicit session-id resume (string) deliberately does NOT --
    // its caller asserted context dependence, so a not-found id is terminal.
    // apra-fleet-lmtg.5: gate on allowFreshSessionFallback too, so an explicit
    // fork (fork="<id>") never degrades here. The mutual-exclusivity guard keeps
    // input.resume at its default true for ANY fork request, so `input.resume
    // === true` alone would also fire for an explicit fork -- a silent
    // wrong-context fresh dispatch the explicit-fork gate exists to prevent.
    // allowFreshSessionFallback is false only for explicit resume/fork; it stays
    // true for resume=true and fork=true, which the AC permits to degrade.
    if (result.code !== 0 && mayRetryFresh() && input.resume === true && agent.sessionId) {
      // apra-fleet-y8q.1: share the remaining max_total_s budget with this
      // retry too -- skip it outright once exhausted (see retryBudget above).
      const staleBudget = retryBudget();
      if (!staleBudget.exhausted) {
        scope.info(`[${resolvedModel}] retrying -- stale session`);
        await killOwnProcess();
        const freshOpts = { ...promptOpts, sessionId: isCallerMinted ? uuid() : undefined, resuming: false, fork: undefined };
        const retryCmd = cmds.buildAgentPromptCommand(provider, freshOpts);
        result = await dispatchAttempt(retryCmd, freshOpts.sessionId, staleBudget.timeoutMs, staleBudget.maxTotalMs);
        parsed = parseDispatch(result);
        if (parsed.usage) _epUsage = parsed.usage;
        const usageLimitResult = checkUsageLimit(result, parsed);
        if (usageLimitResult) return usageLimitResult;
      }
    }

    // Server/overloaded error retry -- single attempt after delay. Skipped for
    // an explicit-id resume (apra-fleet-eft.78.1): the retry starts a fresh
    // session, which would discard the exact context the caller asked to resume.
    if (result.code !== 0 && mayRetryFresh() && isRetryable(provider.classifyError(result.stderr || result.stdout))) {
      // apra-fleet-y8q.1: share the remaining max_total_s budget with this
      // retry too -- skip it outright once exhausted (see retryBudget above).
      const overloadBudget = retryBudget();
      if (!overloadBudget.exhausted) {
        scope.info(`[${resolvedModel}] retrying -- server overloaded`);
        await killOwnProcess();
        await new Promise(r => setTimeout(r, SERVER_RETRY_DELAY_MS));
        const freshOpts = { ...promptOpts, sessionId: isCallerMinted ? uuid() : undefined, resuming: false, fork: undefined };
        const retryCmd = cmds.buildAgentPromptCommand(provider, freshOpts);
        result = await dispatchAttempt(retryCmd, freshOpts.sessionId, overloadBudget.timeoutMs, overloadBudget.maxTotalMs);
        parsed = parseDispatch(result);
        if (parsed.usage) _epUsage = parsed.usage;
        const usageLimitResult = checkUsageLimit(result, parsed);
        if (usageLimitResult) return usageLimitResult;
      }
    }

    _epExitCode = result.code;

    // The CLI has no conversation under the id it was asked to resume or fork
    // (the run was killed before the session was created, or its transcript is
    // gone). Same answer as the pre-launch gate, so callers handle both alike.
    const askedForId = explicitResumeId ?? explicitForkId;
    if (askedForId && provider.isSessionNotFound?.(result, askedForId)) {
      return {
        text: `[FAIL] execute_prompt on "${agent.friendlyName}" failed -- the member has no conversation with session id "${askedForId}", so there is nothing to continue. Send a full, self-contained prompt in a new session (resume=false).`,
        structuredContent: { isError: true, reason: 'session_not_found', sessionId: askedForId },
      };
    }

    // Permission refusals (parsed.permissionDenial). Order matters:
    //
    // 1. A TYPED failure is classified first and wins: a max_turns-terminated
    //    turn, or a nonzero exit the provider classifies as auth / server /
    //    overloaded / workspace_not_trusted. Its reason is what a caller acts
    //    on (fleet-sprint resumes a max_turns turn, re-provisions on auth);
    //    an incidental refusal inside such a turn rides along as an extra
    //    `permissionDenied` field and never turns it into permission_denied.
    //
    // 2. Otherwise the caller's choice decides. `fail_on_permission_denial`
    //    (fleet-sprint passes it) makes any refusal a `permission_denied`
    //    failure the caller can heal with compose_permissions -- except a
    //    denial the provider marks healable:false (Claude auto/bypass mode:
    //    safety classifier or deny rule) on a complete reply, which is only a
    //    warning. Without the flag each provider keeps its v0.4.3 semantics:
    //    Claude's reply stands (a complete reply is a success carrying the
    //    refusals as `permissionWarning`; an incomplete one gets its ordinary
    //    classification with the denial attached), while AGY -- whose headless
    //    denials exit 0 with an empty reply -- still fails permission_denied.
    const denial = parsed.permissionDenial;
    const strictDenials = input.fail_on_permission_denial === true || provider.name !== 'claude';
    const typedFailure = isMaxTurnsResponse(parsed)
      || (result.code !== 0 && TYPED_FAILURE_CATEGORIES.has(provider.classifyError(result.stderr || result.stdout)));
    const replyComplete = result.code === 0 && !parsed.isError && !!parsed.result?.trim();
    let permissionWarning: PermissionDenial | undefined;
    // A denial carried along on a non-permission outcome (typed failure, or
    // non-strict Claude whose reply was not complete).
    let carriedDenial: PermissionDenial | undefined;
    if (denial) {
      if (typedFailure) {
        carriedDenial = denial;
      } else if (replyComplete && (denial.healable === false || !strictDenials)) {
        permissionWarning = denial;
        logWarn('permission_denied_incidental', `"${agent.friendlyName}" (${denial.permissionMode ?? 'unknown'} mode): ${denial.hint} -- reply complete, reported as a warning${denial.healable === false ? '; never auto-granted' : ''}.`);
      } else if (strictDenials) {
        const partial = parsed.result?.trim() ? parsed.result.trim() : undefined;
        // The turn ran: keep the session, usage, budget and PID bookkeeping
        // a completed dispatch gets, so a later resume continues THIS session
        // and the spend is recorded.
        const expectation = sessionExpectation(parsed);
        if (expectation.isMismatch) {
          scope.info(`session-id mismatch: expected=${expectation.expectedSid} got=${parsed.sessionId} -- not persisting`);
          if (mismatchIsTerminal()) return await terminalMismatchFailure(parsed, expectation.expectedSid, { permissionDenied: denial });
        }
        await recordDispatchBookkeeping(parsed, expectation);
        return {
          text: `[FAIL] execute_prompt on "${agent.friendlyName}": permission denied -- ${denial.hint}${partial ? `\n[partial response]\n${partial}` : ''}`,
          structuredContent: {
            isError: true,
            reason: 'permission_denied',
            permissionDenied: denial,
            ...(partial ? { response: partial } : {}),
            ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
            ...(_epUsage ? { usage: toStructuredUsage(_epUsage) } : {}),
          },
        };
      } else {
        carriedDenial = denial;
      }
    }
    const carriedDenialField = carriedDenial ? { permissionDenied: carriedDenial } : {};

    if (result.code !== 0) {
      // GitHub #585: a failed dispatch used to log only exit=N. Log a capped
      // stderr tail plus the last result/error event (logLine applies the
      // usual secret redaction). Success paths log nothing extra.
      logLine('prompt_failure_output', formatPromptFailureTail(result), { id: agent.id, friendlyName: agent.friendlyName }, scope.getInv());
      // apra-fleet-391: surface an auth failure as a STRUCTURED reason (not
      // just prose in `text`) so callers -- notably fleet-sprint's
      // isAuthDispatchError -- can key off it directly instead of regexing
      // the message string. Overloading 'nonzero_exit' for this case was
      // what made auth self-heal impossible to wire reliably upstream.
      const failureCategory: PromptErrorCategory = isMaxTurnsResponse(parsed)
        ? 'max_turns'
        : provider.classifyError(result.stderr || result.stdout);
      return {
        text: buildFailureMessage(agent.friendlyName, agent.agentType === 'local' ? 'local' : 'remote', result, provider, parsed),
        structuredContent: {
          isError: true,
          reason: failureCategory === 'max_turns'
            ? 'max_turns_exhausted'
            : failureCategory === 'auth'
              ? 'auth'
              : failureCategory === 'server'
                ? 'server'
                : failureCategory === 'overloaded'
                  ? 'overloaded'
                  : failureCategory === 'workspace_not_trusted'
                    ? 'workspace_not_trusted'
                    : 'nonzero_exit',
          // apra-fleet-63x.1: a nonzero exit -- most commonly max_turns_exhausted,
          // where the CLI ran real turns and burned real tokens before hitting its
          // ceiling -- still has a REAL parsed usage figure sitting in _epUsage
          // (captured just above from `parsed.usage` regardless of exit code).
          // This branch used to return no `usage` field at all on any failure,
          // so FleetWorkflow.agent() (packages/apra-fleet-workflow/src/workflow/
          // index.mjs, apra-fleet-202.3) saw hasRealUsage=false and never priced
          // it, silently under-counting a sprint's tracked spend (observed: a
          // 10-hour run with dozens of max_turns exhaustions reporting
          // stats.totalCost of $0). Attach it here whenever it's available so
          // the caller can record the real partial cost instead of nothing.
          ...(_epUsage ? { usage: toStructuredUsage(_epUsage) } : {}),
          ...carriedDenialField,
        },
      };
    }

    // Exit 0 but the provider parser extracted NOTHING (no result text)
    // -- observed live (apra-fleet-eft.14, 2026-07-19 stabilization loop):
    // the claude CLI can die silently mid-turn (member-side session
    // transcript stops at a tool_result with no final assistant message)
    // and still exit 0 with EMPTY stdout, so parseResponse falls through
    // to its plain-text fallback with result: ''. Returning that as a
    // success used to hand callers a display wrapper with nothing inside,
    // which schema-extraction layers then misreported as "LLM returned
    // invalid JSON". Classify it at the source as a typed dispatch error
    // instead, with stderr's tail attached for diagnosis.
    //
    // apra-fleet-6z8.1 (lease-of-life gate): before declaring that, cross-check
    // whether the captured pid is STILL ALIVE via a fresh short exec. ssh.ts
    // substitutes code 0 when the channel closes without ever receiving an
    // 'exit' event, so "exit 0 + empty" is ALSO exactly what a torn-down
    // channel over a perfectly healthy, still-running turn looks like (live
    // evidence: pid 89858 running 2+ minutes past the close). Declaring
    // empty_response there orphans the CLI and invites a duplicate concurrent
    // dispatch of the same scope. A confirmed-dead pid keeps today's behavior
    // verbatim.
    if (!parsed.result || parsed.result.trim() === '') {
      const recovery = await recoverOrphanedDispatch({
        strategy,
        cmds,
        pid: capturedPid,
        durablePath,
        // apra-fleet-7dir.5.4: the SAME predicate that decides `durablePath`
        // above -- the mirror and recovery are one decision, and enabling
        // either alone is inert (no file to read / a file nothing reads).
        unsupported: !durableMirrorSupported,
        os: getAgentOS(agent),
        // Live for gitbash members now that `unsupported` no longer
        // short-circuits every Windows member: it selects the POSIX
        // `kill -0` / `cat` probes over the PowerShell ones (apra-fleet-7dir.2.4).
        shell: getAgentShell(agent),
        maxWaitMs: maxTotalMs !== undefined ? retryBudget().maxTotalMs : undefined,
        scope,
      });

      if (recovery.status === 'timeout') {
        scope.info(`orphan recovery timed out after ${Math.round((recovery.waitedMs ?? 0) / 1000)}s -- pid killed`);
        return {
          text: `[FAIL] execute_prompt on "${agent.friendlyName}" lost its SSH channel while the member CLI (pid ${capturedPid}) was still running, and that process was still alive after the recovery window (${Math.round((recovery.waitedMs ?? 0) / 1000)}s). The process has been killed; no result was recovered. This is NOT an empty response -- do not treat it as a failed turn without checking the member's session transcript first.`,
          structuredContent: { isError: true, reason: 'orphan_recovery_timeout' },
        };
      }

      if (recovery.status === 'recovered' && recovery.stdout) {
        // Feed the durable output through the normal provider parse path,
        // exactly as if it had arrived on the original channel.
        const recoveredResult = maskResult({ stdout: recovery.stdout, stderr: result.stderr ?? '', code: 0 }, storedEnvSecrets(agent));
        const recoveredParsed = parseDispatch(recoveredResult);
        if (recoveredParsed.result && recoveredParsed.result.trim() !== '') {
          scope.info(`recovered the real result from the durable output file after a false-alarm empty_response (waited ${Math.round((recovery.waitedMs ?? 0) / 1000)}s)`);
          parsed = recoveredParsed;
          if (parsed.usage) _epUsage = parsed.usage;
          const usageLimitResult = checkUsageLimit(recoveredResult, recoveredParsed);
          if (usageLimitResult) return usageLimitResult;
        }
      }

      // apra-fleet-6a7.1: the code!==0 workspace_not_trusted classification
      // above (~line 1048) never sees this branch -- exit 0 + empty stdout is
      // a SEPARATE path, but live evidence (apra-fleet-2g2, fleet-win-dev1,
      // 2026-08-02) showed it can be caused by the exact same trust-gate
      // failure: exited 0, empty stdout, and the stderr tail contained the
      // exact matched phrase, so the code!==0 classifier never ran. Classify
      // it here too and -- unlike that path, which only advises a manual fix
      // -- self-heal via the same seedWorkspaceTrust/ensureWorkspaceTrusted
      // path compose_permissions already uses, then retry the dispatch
      // exactly once (gated by trustHealAttempted, mirroring runGitStep's
      // onAuthFailure shape: a repeat failure after the heal is terminal, not
      // looped).
      if ((!parsed.result || parsed.result.trim() === '')
        && mayRetryFresh()
        && provider.classifyError(result.stderr || result.stdout) === 'workspace_not_trusted'
        && !trustHealAttempted) {
        trustHealAttempted = true;
        scope.info(`[${resolvedModel}] exit-0/empty-stdout classified as workspace_not_trusted -- self-healing (seedWorkspaceTrust) once, then retrying the dispatch`);
        await seedWorkspaceTrust(agent, strategy, 'execute_prompt');
        const healBudget = retryBudget();
        if (!healBudget.exhausted) {
          await killOwnProcess();
          const freshOpts = { ...promptOpts, sessionId: isCallerMinted ? uuid() : undefined, resuming: false, fork: undefined };
          const retryCmd = cmds.buildAgentPromptCommand(provider, freshOpts);
          result = await dispatchAttempt(retryCmd, freshOpts.sessionId, healBudget.timeoutMs, healBudget.maxTotalMs);
          parsed = parseDispatch(result);
          if (parsed.usage) _epUsage = parsed.usage;
          const usageLimitResult = checkUsageLimit(result, parsed);
          if (usageLimitResult) return usageLimitResult;
        }
      }

      if (!parsed.result || parsed.result.trim() === '') {
        const stderrTail = (result.stderr || '').trim().slice(-500);
        const trustClassified = provider.classifyError(result.stderr || result.stdout) === 'workspace_not_trusted';
        return {
          text: trustClassified
            ? `[FAIL] ${workspaceNotTrustedAdvice(agent.friendlyName)}\n${stderrTail}`
            : `[FAIL] execute_prompt on "${agent.friendlyName}" exited 0 but produced no parseable output (empty result -- the member CLI likely died mid-turn without printing its result envelope).${stderrTail ? `\n[stderr tail]\n${stderrTail}` : ''}`,
          structuredContent: { isError: true, reason: trustClassified ? 'workspace_not_trusted' : 'empty_response', ...carriedDenialField },
        };
      }
    }

    // Session-id assertion (see sessionExpectation).
    const { expectedSid, isMismatch } = sessionExpectation(parsed);
    if (isMismatch) {
      scope.info(`session-id mismatch: expected=${expectedSid} got=${parsed.sessionId} -- not persisting`);
      if (mismatchIsTerminal()) return await terminalMismatchFailure(parsed, expectedSid);
      touchAgent(agent.id, undefined);
    } else {
      touchAgent(agent.id, parsed.sessionId ?? expectedSid);
    }
    recordLandedSession(parsed.sessionId ?? tap.attempt?.sessionId ?? expectedSid);
    clearStoredPidIf(agent.id, capturedPid);

    if (parsed.usage) {
      const prev = agent.tokenUsage ?? { input: 0, output: 0 };
      updateAgent(agent.id, {
        tokenUsage: {
          input: prev.input + parsed.usage.input_tokens,
          output: prev.output + parsed.usage.output_tokens,
        },
      });
      // Per-session cumulative tracking for context-headroom admission
      // (apra-fleet-eft.81.1) -- separate from the per-member lifetime total
      // just above. Keyed by whichever session id this dispatch actually
      // landed on (the returned id, falling back to the minted/resumed one),
      // so the NEXT admission check on this same session sees this dispatch's
      // usage already accounted for.
      recordSessionUsage(parsed.sessionId ?? mintedId, parsed.usage);
    }

    // Usage/budget accounting (apra-fleet-eft.80.2): account this dispatch's
    // token usage against the scope's budget (self-metered only when the
    // provider has no native getUsage()), then attach the usage block to the
    // result when the warning band is crossed. Nothing is attached below the
    // band, and nothing happens at all when no budget is configured.
    let budgetUsage: BudgetUsageBlock | undefined;
    if (budgetScope && parsed.usage) {
      const postBudget = await recordAndEvaluate({ scope: budgetScope, agent, provider, tier: resolvedTier, usage: parsed.usage, model: resolution.model_fallback?.fallbackModel });
      if (postBudget?.warned) budgetUsage = postBudget.block;
    }

    let output = `[RESULT] Response from ${agent.friendlyName}:

${parsed.result}`;
    const repliedSid = parsed.sessionId ?? tap.attempt?.sessionId;
    if (repliedSid) output += `

---
session: ${repliedSid}`;
    // Auto-harvest learnings from session output (fire-and-forget)
    if (parsed.result) {
      // apra-fleet-tm7.2: always pass resolvedWorkFolder, local or remote.
      // getKbProviders(undefined) falls back to slugFor(process.cwd()) --
      // the FLEET SERVER's own cwd, not any generic 'default' -- so omitting
      // repo_path for remote members would silently route their harvested
      // learnings into the server's own repo KB (the exact defect apra-fleet-tm7
      // describes).
      //
      // apra-fleet-b4g.6: repo_remote_url (apra-fleet-b4g.1) is how a REMOTE
      // member's call reaches the SAME shared project KB a local clone would --
      // without it, resolvedWorkFolder is a path on the remote host that will
      // almost never exist on this (fleet server) machine, resolveProjectSlug's
      // git calls on it fail with ENOENT, and it falls through to the literal
      // 'default' slug, pooling every such member's harvest into one shared,
      // useless bucket (no cross-repo contamination, but no real routing
      // either). knownRepoRemoteUrl() forwards it whenever the member's own
      // registration record already carries a genuine URL. It deliberately does
      // NOT construct one from agent.gitRepos' bare "owner/repo" access-list
      // entries (see src/services/vcs/github.ts's own
      // https://github.com/${repo}.git construction for a DIFFERENT, narrower
      // purpose -- connectivity testing) or shell out to the member host to
      // discover it: guessing a URL that turns out wrong would route the
      // harvest into a KB slug that does not match the repo's real local-clone
      // slug, which is worse than today's honest 'default' degradation. When no
      // genuine URL is known, behaviour is unchanged from before this fix.
      // The URL is forwarded for REMOTE members only (autoHarvestAnchor): a
      // LOCAL member's folder is anchored by folder alone, like an interactive
      // kb_* call, so both resolve the same provider key and X-Repository.
      // KB-TRUST PHASE 1 (apra-fleet-4wz.8): report the harvest counters. This is
      // the highest-volume KB writer and its result was previously discarded
      // entirely, so entries_rejected -- the fail-closed signal -- was invisible
      // on the one path that produces most of it. Rejections are EXPECTED to
      // dominate here: harvest's regex extraction frequently yields no file
      // paths at all, and an entry with no basis is refused by design. A high
      // rejected count is the invariant working, not a regression to tune away.
      void import('./kb-harvest.js')
        .then(({ kbHarvest }) =>
          // Explicit in-process anchor (not a tool input): this harvest is for
          // the dispatched member's repo, not the server's own session.
          kbHarvest({
            session_transcript: parsed.result,
            session_id: parsed.sessionId,
          }, autoHarvestAnchor(agent, resolvedWorkFolder))
        )
        .then((raw: string) => {
          try {
            const r = JSON.parse(raw) as { entries_captured: number; entries_updated: number; entries_skipped: number; entries_rejected: number; entries_failed?: number };
            const failed = r.entries_failed ?? 0;
            if (r.entries_captured || r.entries_updated || r.entries_skipped || r.entries_rejected || failed) {
              logLine('kb_harvest', `auto-harvest: captured=${r.entries_captured} updated=${r.entries_updated} skipped=${r.entries_skipped} rejected=${r.entries_rejected} failed=${failed}`);
            }
          } catch {
            // A non-JSON payload is not worth failing a fire-and-forget harvest over.
          }
        })
        .catch((err: Error) => logWarn('kb_harvest', `auto-harvest failed: ${err.message}`));
    }

    if (heuristicWarningSuffix) output += heuristicWarningSuffix;
    // A refusal that did not fail the dispatch (incidental, or carried on a
    // turn that still exited 0) rides on the success as a warning.
    const successWarning = permissionWarning ?? carriedDenial;
    if (successWarning) output += `\n\n[WARN] ${successWarning.hint}`;
    return {
      text: output,
      structuredContent: {
        response: parsed.result,
        ...(_epUsage ? { usage: toStructuredUsage(_epUsage) } : {}),
        ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
        ...(contextWarning ? { contextWarning } : {}),
        ...(budgetUsage ? { budgetUsage } : {}),
        ...(successWarning ? { permissionWarning: successWarning } : {}),
      },
    };
  } catch (err: any) {
    if (err instanceof LaunchRefusedError && !tap.attempt) {
      _epError = err.message;
      throw err; // the outer catch builds the result
    }
    // apra-fleet-lqdz.9: a timeout / max_total_s / stall / cancel kill took
    // the agent's whole process tree down on the member; any pid it left
    // alive is reported in the typed result (reapSurvivors), never dropped.
    // Capped under EXECUTE_PROMPT_CLEANUP_RESERVE_MS: a kill still running
    // then goes unreported rather than delaying the result past the budget.
    const survivors = await collectTreeKills(agent.id, REAP_COLLECT_CAP_MS);
    const reap = survivors && survivors.length > 0 ? { reapSurvivors: survivors } : {};
    const reapNote = survivors && survivors.length > 0
      ? ` WARNING: the process-tree kill left pid ${survivors.join(', ')} alive on the member.`
      : '';
    // apra-fleet-3c9.1: a confirmed stall aborted the in-flight execCommand (and
    // NOT the MCP client). Surface it as a typed 'stalled' error so the dispatch
    // settles here -- well under the client hard timeout -- instead of being
    // mislabeled dispatch_failed or waiting out the full deadline.
    if (stallAbortController.signal.aborted && !cancelSignal?.aborted && (stallReason as StallReason) === 'agent_never_started') {
      _epError = 'dispatch aborted: agent never started (session log never appeared)';
      return {
        text: `[FAIL] execute_prompt on "${agent.friendlyName}" was aborted: the agent never started -- its session log never appeared at the expected path within the inactivity threshold (timeout_s). Its process was killed and the dispatch cancelled.${reapNote}`,
        structuredContent: { isError: true, reason: 'agent_never_started', ...reap },
      };
    }
    if (stallAbortController.signal.aborted && !cancelSignal?.aborted) {
      _epError = 'dispatch aborted by confirmed stall';
      return {
        text: `[FAIL] execute_prompt on "${agent.friendlyName}" was aborted after a confirmed stall -- the remote turn made no progress for the stall threshold, its process was killed, and the in-flight dispatch was cancelled immediately rather than waiting out the client timeout.${reapNote}`,
        structuredContent: { isError: true, reason: 'stalled', ...reap },
      };
    }
    // GitHub #563: the shared max_total_s ceiling fired -- a typed error.
    if (isMaxTotalKill(err)) {
      _epError = err.message;
      const r = maxTotalTimeResult();
      return { text: r.text + reapNote, structuredContent: { ...r.structuredContent, ...reap } };
    }
    // Only mark offline for genuine SSH/network connection failures, not for cancellations
    _epOffline = !!(err.message && /ssh|network|econnrefused|ehostunreach|connection timed out/i.test(err.message));
    _epError = err.message;
    return {
      text: `[FAIL] Failed to execute prompt on "${agent.friendlyName}": ${err.message}${reapNote}`,
      structuredContent: { isError: true, reason: 'dispatch_failed', ...reap },
    };
  } finally {
    caller.detach();
    if (caller.detached()) {
      const inv = scope.getInv();
      const exitCode = typeof _epExitCode === 'number' ? _epExitCode : undefined;
      const lastSid = tap.attempt?.sessionId;
      const epError = _epError;
      tap.onDetachedEnd = (res, thrown) => {
        const sc = typeof res === 'object' && res ? res.structuredContent : undefined;
        const failed = thrown !== undefined || !res || typeof res === 'string' || sc?.isError === true;
        const reason = failed
          ? (typeof sc?.reason === 'string' ? sc.reason
            : thrown !== undefined ? `exception: ${String((thrown as Error)?.message ?? thrown)}`
            : (epError ?? 'no structured result'))
          : undefined;
        const sessionId = typeof sc?.sessionId === 'string' ? sc.sessionId : lastSid;
        const end = { outcome: failed ? 'failed' as const : 'ok' as const, exitCode, reason, sessionId };
        finishDetached(agent.id, 'execute_prompt', inv, end);
        logLine('execute_prompt', `caller had disconnected; dispatch ended: ${end.outcome}${exitCode !== undefined ? ` exit=${exitCode}` : ''}${reason ? ` reason=${reason}` : ''}${sessionId ? ` session=${sessionId}` : ''}`, agent, inv);
      };
    }
    const _epTok = _epUsage ? ` in=${_epUsage.input_tokens} out=${_epUsage.output_tokens} cache_read=${_epUsage.cache_read_input_tokens ?? 0} cache_write=${_epUsage.cache_creation_input_tokens ?? 0}` : '';
    if (_epExitCode === 'error') scope.abort(`${_epError ?? 'exception'}${_epTok}`);
    else if (_epExitCode !== 0) scope.fail(`exit=${_epExitCode}${_epTok}`);
    else scope.ok(`exit=0${_epTok}`);
    endLiveVcs();
    // Before the release: the next run writes the same prompt file.
    await deletePromptFile(agent, strategy, promptFilePath, [...(durablePath ? [durablePath] : []), ...stagedEnvPaths, ...sessionMcpCleanup], heldByNewerRun());
    // A stall already released the lock and wrote its own status.
    if (!heldByNewerRun()) {
      if (!clearedByStall) {
        writeStatusline(new Map([[agent.id, _epOffline ? 'offline' : 'idle']]));
        inFlightAgents.delete(agent.id);
      }
      stallDetector.remove(agent.id);
    }
  }
  } catch (err) {
    // The stall detector writes busy(mm:ss) on every tick once its entry
    // exists; removing the entry alone would leave that busy persisted.
    if (claimGuardActive) releaseMember();
    // A stall released the lock and wrote its own status, but not its entry.
    else if (clearedByStall && !heldByNewerRun()) getStallDetector().remove(agent.id);
    if (err instanceof LaunchRefusedError) {
      logLine('execute_prompt', `nothing launched: ${err.message}`, agent);
      return {
        text: `[FAIL] Failed to execute prompt on "${agent.friendlyName}": ${err.message}`,
        structuredContent: { isError: true, reason: err.reason, dispatched: false },
      };
    }
    throw err;
  } finally {
    // Every exit since the claim. A newer run's marker is left alone.
    if (runningDispatches.get(agent.id) === running) runningDispatches.delete(agent.id);
  }
}
