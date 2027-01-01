import { secretInstruction } from '../services/secret-instruction.js';
import os from 'node:os';
import { gzipSync } from 'node:zlib';
import { z } from 'zod';
import { getStrategy } from '../services/strategy.js';
import { getOsCommands } from '../os/index.js';
import { getAgentOS, getAgentShell, isPosixShell, touchAgent } from '../utils/agent-helpers.js';
import { memberIdentifier, resolveMember } from '../utils/resolve-member.js';
import { maskResult, stageAuthEnv, removeMemberSecretFile, SecretDeliveryError, type StagedAuthEnv } from '../services/member-secret-env.js';
import { markBusy, noteDetachedTask } from '../services/member-busy.js';
import { beginLiveVcsDispatch, beginLiveVcsTask, renewLiveVcsSignIns } from '../services/live-vcs-renewal.js';
import { getAgent } from '../services/registry.js';
import { taskAliveCommand } from './monitor-task.js';
import { ensureCloudReady } from '../services/cloud/lifecycle.js';
import { generateTaskWrapper, generateTaskWrapperWindows } from '../services/cloud/task-wrapper.js';
import { escapeShellArg, escapePowerShellArg, escapeWindowsArg } from '../utils/shell-escape.js';
import { wrapPowerShellEncoded } from '../os/windows.js';
import { liveDenyByBoundText, lookupLiveSecret, lookupServerSecretMeta, registerTaskCredentials, type NetworkPolicy } from '../services/credential-store.js';
import { liveSecretAllowsMember, resolveCommandSecret } from '../services/live-secret-cache.js';
import { LogScope, maskSecrets, truncateForLog, logLine, logWarn } from '../utils/log-helpers.js';
import { getLogPreviewChars } from '../services/user-config.js';
import { killMemberPid } from '../utils/pid-helpers.js';
import { watchCaller } from '../services/mcp-client-cancel.js';
import { markDetached, finishDetached, type DetachedDispatch } from '../services/detached-dispatch.js';
import { preflightCheck } from '../services/preflight-check.js';
import { vcsGitEnvPrefix } from '../services/vcs-git-env.js';
import { findSecretTokens, legacyTokenWarning, redactSecretTokens } from '../services/secret-token.js';
import { storedEnvSecrets } from '../utils/auth-env.js';
import { knownSecretForms, redactSecretValues, secretPieceSpellings } from '../utils/redact-known-secrets.js';
import type { Agent } from '../types.js';
import type { OsCommands } from '../os/index.js';

export function resolveTilde(p: string): string {
  if (p === '~' || p.startsWith('~/')) {
    return p.replace('~', os.homedir());
  }
  return p;
}

/** Largest max_total_s whose millisecond value still fits Node's 32-bit timer (2^31-1 ms). */
export const MAX_TOTAL_S_LIMIT = 2147483;

export const executeCommandSchema = z.object({
  ...memberIdentifier,
  command: z.string().describe('The shell command to execute'),
  timeout_s: z.number().default(120).describe('Inactivity timeout in seconds (default: 120s / 2 minutes). The timer resets on every stdout/stderr chunk, so it is NOT a total time limit: on local and SSH members a command that keeps printing runs past it. Exception: on a relay member without max_total_s, the call fails with reason timeout once timeout_s has elapsed in total, even while output flows (the command itself is not killed by that). Use max_total_s for a hard wall-clock ceiling.'),
  max_total_s: z.number().positive().max(MAX_TOTAL_S_LIMIT).optional().describe(`Hard wall-clock ceiling in seconds (max ${MAX_TOTAL_S_LIMIT}) -- the command is killed after this total elapsed time regardless of output activity, and the call returns an error with reason max_total_time. If omitted, there is no total time limit on local and SSH members (only the timeout_s inactivity timeout applies; relay members: see timeout_s). Not supported with long_running.`),
  run_from: z.string().optional().describe("Override directory to run from. Defaults to member's registered work folder -- rarely needed."),
  long_running: z.boolean().optional().default(false).describe('Run as background task; returns task_id for use with monitor_task'),
  max_retries: z.number().int().min(0).max(10).optional().default(3).describe('Max crash retries (long_running only)'),
  restart_command: z.string().optional().describe('Command for retry runs, e.g. checkpoint resume (long_running only)'),
});

export type ExecuteCommandInput = z.infer<typeof executeCommandSchema>;

// Best-effort heuristic -- not a security boundary. A command can always reach
// the network in a way no word list catches (a script file, an alias, a
// language runtime); docs/secret-variables.md says so.
// gh (GitHub CLI), the PowerShell aliases iwr/irm (with or without a URL on the
// line) and Start-BitsTransfer are network tools too.
const NETWORK_TOOL_RE = /\b(curl|wget|ssh|sftp|scp|rsync|nc|netcat|http|fetch|gh|iwr|irm|Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer)\b/i;

// git subcommands that reach the network: push, pull, fetch, clone, ls-remote,
// remote update, submodule update/sync, lfs push/fetch/pull. Global options
// may precede the subcommand (git -C dir push, git -c k=v fetch,
// git -c k="a b" fetch, git --git-dir=x fetch). The executable may be spelled
// git.exe / git.cmd, quoted ("git", 'git', "C:\...\git.exe") or run through
// the PowerShell call operator (& git.exe push). Local subcommands (status,
// log, commit, diff, add...) never match.
// One shell word: unquoted characters and quoted runs joined, so k="a b" is one
// word. One character per unquoted step keeps the repetition unambiguous (no
// nested quantifier to backtrack through).
const GIT_ARG = String.raw`(?:"[^"]*"|'[^']*'|[^\s"'])+`;
// Options between a subcommand and its verb (git submodule --quiet update).
const GIT_SUB_OPTS = String.raw`(?:\s+-[\w-]+(?:=${GIT_ARG})?)*`;
// Each global option has exactly one parse: a flag that takes a separate value
// (-C, -c, --git-dir...) never also matches as a bare flag, so a run like
// "-c -c -c ..." cannot backtrack exponentially.
const GIT_VALUE_LONG = 'git-dir|work-tree|namespace|exec-path';
const GIT_NETWORK_RE = new RegExp(
  String.raw`\bgit(?:\.exe|\.cmd)?["']?(?:\s+(?:-[Cc]\s+${GIT_ARG}|--(?:${GIT_VALUE_LONG})\s+${GIT_ARG}|--(?!(?:${GIT_VALUE_LONG})\s)[\w-]+(?:=${GIT_ARG})?|-(?![Cc])\w))*\s+(?:push|pull|fetch|clone|ls-remote|remote\s+update|submodule${GIT_SUB_OPTS}\s+(?:update|sync)|lfs${GIT_SUB_OPTS}\s+(?:push|fetch|pull))(?![\w-])`,
  'i',
);

/**
 * True when a resolved command string invokes a network tool or a git network
 * subcommand. Used for network_policy=deny.
 */
export function usesNetworkTool(cmd: string | undefined): boolean {
  return !!cmd && (NETWORK_TOOL_RE.test(cmd) || GIT_NETWORK_RE.test(cmd));
}

// Matches raw sec:// credential handles that must never reach shell or LLM
const SEC_RE = /sec:\/\/[a-zA-Z0-9_]+/;

/** Cap command output before logging it, to protect the fleet log from huge dumps. */
function capForLog(text: string, maxLines = 50, maxChars = 4000): string {
  let t = text.length > maxChars ? text.slice(0, maxChars) + '\n... [output truncated]' : text;
  const lines = t.split('\n');
  if (lines.length > maxLines) {
    t = lines.slice(0, maxLines).join('\n') + `\n... [+${lines.length - maxLines} more lines]`;
  }
  return t;
}

interface ResolvedCredential {
  name: string;
  plaintext: string;
  network_policy: NetworkPolicy;
  /** Set for a live secret: the minted token's expires_at. */
  liveExpiresAt?: string;
  /** The secret was stored with the removed confirm policy and now reads as allow. */
  migratedFrom?: 'confirm';
}

/** Names already warned about as migrated from confirm, in this server process. */
const warnedMigratedFromConfirm = new Set<string>();

/**
 * A one-time warning (per secret, per server process) that a secret used by a
 * command was migrated from the removed confirm policy to allow, so its
 * network use is no longer gated. Returns undefined when already warned.
 */
export function migratedFromConfirmWarning(name: string): string | undefined {
  if (warnedMigratedFromConfirm.has(name)) return undefined;
  warnedMigratedFromConfirm.add(name);
  return `[WARN] secret '${name}' was stored with the removed network policy confirm and now has policy allow: commands using it are not stopped from reaching the network. ` +
    `To block that, run apra-fleet secret --update ${name} --deny; to keep allow and clear this warning, run apra-fleet secret --update ${name} --allow.`;
}

/** Test-only: forget which secrets were warned about. */
export function __resetMigratedFromConfirmWarnings(): void {
  warnedMigratedFromConfirm.clear();
}

/**
 * Scan a command string for {{secret.NAME}} tokens (the legacy {{secure.NAME}}
 * spelling is also accepted, with a deprecation warning), resolve each from
 * the credential store, and return the substituted command plus metadata for
 * output redaction and egress checks.
 *
 * Returns an error string if any token cannot be resolved or is blocked.
 */
async function resolveSecretTokens(
  command: string,
  agentOs: 'windows' | 'macos' | 'linux',
  callingMember: string,
  agentShell: ReturnType<typeof getAgentShell>,
): Promise<{ resolved: string; credentials: ResolvedCredential[]; legacyWarning?: string } | { error: string; code: SecretRefusalCode }> {
  // Refuse if raw sec:// handles appear (these should not be passed to commands)
  if (/sec:\/\/[a-zA-Z0-9_]+/.test(command)) {
    return { code: 'E-SECRET-RAW-HANDLE', error: RAW_HANDLE_REFUSAL };
  }

  const tokens = findSecretTokens(command);
  const credentials: ResolvedCredential[] = [];
  let resolved = command;

  // Collect all unique token names first
  const tokenNames = new Set(tokens.map((t) => t.name));
  const legacyNames = tokens.filter((t) => t.legacy).map((t) => t.name);

  for (const name of tokenNames) {
    const entry = await resolveCommandSecret(name, callingMember);
    if (!entry) {
      return { code: 'E-SECRET-NOT-FOUND', error: secretInstruction(name) };
    }
    if ('denied' in entry) return { code: 'unavailable' in entry && entry.unavailable ? 'E-SECRET-UNAVAILABLE' : 'E-SECRET-MEMBER-NOT-ALLOWED', error: entry.denied };
    if ('expired' in entry) return { code: 'E-SECRET-EXPIRED', error: entry.expired };
    if ('failed' in entry) return { code: 'E-LIVE-SECRET', error: entry.failed };
    credentials.push({
      name, plaintext: entry.plaintext, network_policy: entry.meta.network_policy,
      ...(entry.meta.kind === 'live' && entry.meta.expiresAt ? { liveExpiresAt: entry.meta.expiresAt } : {}),
      ...(entry.meta.migratedFrom ? { migratedFrom: entry.meta.migratedFrom } : {}),
    });
  }

  // Substitute tokens with shell-escaped values, chosen by the member's actual
  // shell rather than its OS alone. A Windows member with no shell recorded
  // (or pwsh7/powershell5) still runs under PowerShell, so single-quote
  // escaping applies (internal single quotes doubled ''), which is safer than
  // cmd.exe double-quote + ^ escaping that PowerShell handles unreliably. But
  // after the shell probe, a Windows member with Git for Windows records
  // shell=gitbash and cleanExec routes the command through bash.exe -- a
  // PowerShell-quoted credential handed to bash arrives corrupt, so that case
  // must use POSIX escaping instead (apra-fleet-7dir.5.1).
  for (const cred of credentials) {
    const escaped = isPosixShell(agentOs, agentShell)
      ? escapeShellArg(cred.plaintext)
      : escapePowerShellArg(cred.plaintext);
    // A function: in a replacement text, $$, $& and the like in the value would be patterns.
    resolved = resolved.replaceAll(`{{secret.${cred.name}}}`, () => escaped);
    resolved = resolved.replaceAll(`{{secure.${cred.name}}}`, () => escaped); // legacy spelling
  }

  const legacyWarning = legacyNames.length > 0 ? legacyTokenWarning(legacyNames) : undefined;
  return { resolved, credentials, legacyWarning };
}

/**
 * Add `more` to `into` for redaction. Keyed by name and value, because a live
 * secret can resolve to a different token in command and restart_command when
 * it refreshes between the two, and every token sent must be redacted.
 */
export function mergeCredentials(into: ResolvedCredential[], more: ResolvedCredential[]): void {
  for (const cred of more) {
    if (!into.some(c => c.name === cred.name && c.plaintext === cred.plaintext)) into.push(cred);
  }
}

/**
 * Stable codes for an execute_command refusal over a {{secret.NAME}} (nothing
 * ran). The text is "[FAIL] <code>: <message>"; structuredContent carries the
 * same code, reason 'secret_refused', isError and exitCode -1.
 */
export type SecretRefusalCode =
  | 'E-SECRET-NOT-FOUND'
  | 'E-SECRET-EXPIRED'
  | 'E-SECRET-MEMBER-NOT-ALLOWED'
  | 'E-SECRET-UNAVAILABLE'
  | 'E-SECRET-POLICY-DENY'
  | 'E-SECRET-RAW-HANDLE'
  | 'E-LIVE-SECRET';

export const SECRET_REFUSED_REASON = 'secret_refused';

const RAW_HANDLE_REFUSAL = 'Credentials cannot be passed to LLM sessions -- use {{secret.NAME}} tokens instead of sec:// handles.';

/** A secret refusal as an MCP error result (isError on the result and in structuredContent). */
export function secretRefusal(code: SecretRefusalCode, message: string): ExecuteCommandResult {
  // A live helper's message already starts with its code.
  const body = message.startsWith(`${code}:`) ? message : `${code}: ${message}`;
  return {
    text: `[FAIL] ${body}`,
    isError: true,
    structuredContent: { isError: true, reason: SECRET_REFUSED_REASON, code, exitCode: -1, stdout: '', stderr: message },
  };
}

/**
 * The refusal when a deny policy stops `name` going out in a network command.
 * A live secret that is deny because of a bound secret names that one.
 */
function egressDenied(name: string): ExecuteCommandResult {
  return secretRefusal('E-SECRET-POLICY-DENY', liveDenyByBoundText(name)
    ?? `Blocked: credential "${name}" has network_policy=deny and the command or restart_command contains a network tool.`);
}

/**
 * Replace credential values in output with [REDACTED] (never the secret name):
 * the raw value and every escaped/encoded form of it (knownSecretForms), so a
 * shell that echoes the substituted command line back is masked too, and what
 * is left of a value in an error that cuts or wraps the command.
 */
function redactOutput(output: string, secrets: string[]): string {
  return redactSecretValues(output, secrets, '[REDACTED]');
}

/**
 * The shell a member's commands run in: ONE resolution, from the member's
 * os and registered shell, shared by every execute_command path (plain and
 * long_running) -- the secret escaping, the command payload, the git env
 * prefix and the shell that runs a long_running task all follow it.
 */
export function resolveCommandShell(agent: Agent): {
  os: ReturnType<typeof getAgentOS>;
  shell: ReturnType<typeof getAgentShell>;
  posix: boolean;
  cmds: OsCommands;
} {
  const agentOs = getAgentOS(agent);
  const shell = getAgentShell(agent);
  return { os: agentOs, shell, posix: isPosixShell(agentOs, shell), cmds: getOsCommands(agentOs, shell) };
}

/**
 * The command as the member's shell runs it from `folder`. A POSIX shell gets
 * the command as DATA (`eval '<command>'`), never spliced in as raw syntax.
 */
export function commandInWorkFolder(sh: ReturnType<typeof resolveCommandShell>, folder: string, command: string): string {
  return sh.cmds.wrapInWorkFolder(folder, sh.posix ? 'eval ' + escapeShellArg(command) : command);
}

export interface ExecuteCommandStructured {
  exitCode: number;
  stdout: string;
  stderr: string;
  isError?: boolean;
  reason?: string;
  /** With reason 'secret_refused': the stable refusal code (SecretRefusalCode). */
  code?: SecretRefusalCode;
  /** The member's stored credential env vars could not be delivered safely, so the command ran without them. */
  storedEnvNotDelivered?: 'secret_delivery_unavailable';
  [key: string]: unknown;
}

export interface ExecuteCommandResult {
  text: string;
  structuredContent?: ExecuteCommandStructured;
  /** Set on a refusal: the MCP result is an error (see secretRefusal). */
  isError?: boolean;
}

/**
 * Machine-readable reasons an execute_command call failed before it could
 * report a real exit code. 'timeout' is the inactivity timeout, 'max_total_time'
 * the hard total-time cap, 'transport_error' any other rejection from the
 * strategy (connection refused/reset, ssh channel failure, ...).
 */
export type ExecuteCommandFailureReason = 'timeout' | 'max_total_time' | 'transport_error' | 'launch_failed';

/**
 * Printed by a long_running launch script only after the task wrapper has
 * started on the member (its task.pid exists, or its status.json already
 * reports a finished task). A launch without it is a failed launch.
 */
export const TASK_READY_MARKER = 'FLEET_TASK_READY';

/**
 * How long a long_running launch script waits for the wrapper to start. The
 * wait prints nothing, so it stays well inside the inactivity timeout
 * (timeout_s) that the launch command itself runs under; capped at 30s.
 */
export function launchReadyPollMs(timeoutS: number): number {
  return Math.round(Math.min(30_000, Math.max(1_000, timeoutS * 1000 * 0.75)));
}

/** True when a long_running launch exited 0 and confirmed the task started. */
export function launchSucceeded(result: { code: number; stdout: string }): boolean {
  return result.code === 0 && new RegExp(`^${TASK_READY_MARKER}\\r?$`, 'm').test(result.stdout ?? '');
}

/** Classify a rejection from strategy.execCommand into a failure reason. */
export function classifyExecFailure(err: unknown): ExecuteCommandFailureReason {
  const message = err instanceof Error ? err.message : String(err ?? '');
  if (/exceeded max total time/i.test(message)) return 'max_total_time';
  if (/\btimed out\b/i.test(message)) return 'timeout';
  return 'transport_error';
}

/**
 * Build the failure result for a command that never produced an exit code.
 * The text keeps the human-readable "Failed to ..." wording; the structured
 * channel carries isError + reason so a programmatic caller (e.g.
 * FleetWorkflow.command()) cannot mistake it for success. exitCode is -1, never
 * a fake 0.
 */
function execFailureResult(text: string, reason: ExecuteCommandFailureReason | 'cloud_start_failed', detail: string): ExecuteCommandResult {
  return {
    text,
    structuredContent: { isError: true, reason, exitCode: -1, stdout: '', stderr: detail },
  };
}

export async function executeCommand(input: ExecuteCommandInput, extra?: any): Promise<string | ExecuteCommandResult> {
  const agentOrError = resolveMember(input.member_id, input.member_name);
  if (typeof agentOrError === 'string') return agentOrError;
  let agent: Agent;
  try {
    agent = await ensureCloudReady(agentOrError as Agent); // auto-start if stopped
  } catch (err: any) {
    return execFailureResult(`Failed to execute command on "${(agentOrError as Agent).friendlyName}": ${err.message}`, 'cloud_start_failed', err.message);
  }

  // Pre-dispatch connectivity check (apra-fleet preflight-check): verify the
  // member is reachable before attempting the command. Skips LLM auth check
  // since execute_command runs shell commands, not LLM prompts.
  if (agent.agentType !== 'local') {
    const preflight = await preflightCheck(agent, { skipAuth: true });
    if (!preflight.ok) {
      // Reuse the same preflight.code-to-reason mapping execute-prompt.ts uses,
      // so errors.mjs's classifiers (isNonRetryableDispatchError,
      // isAuthDispatchError, INFRA_DISPATCH_REASONS) recognize execute_command
      // preflight failures the same way they recognize execute_prompt ones,
      // instead of falling through unclassified as the generic 'preflight_failed'.
      const preflightReason = preflight.code === 'offline' ? 'preflight_offline'
        : preflight.code === 'auth_expired' ? 'preflight_auth_expired'
        : preflight.code === 'auth_missing' ? 'preflight_auth_missing'
        : 'preflight_offline';
      return {
        text: `[FAIL] Pre-dispatch check failed for "${agent.friendlyName}": ${preflight.reason}`,
        structuredContent: {
          isError: true,
          reason: preflightReason,
          exitCode: -1,
          stdout: '',
          stderr: preflight.reason ?? 'preflight check failed',
        },
      };
    }
  }

  const strategy = getStrategy(agent);
    const scope = new LogScope('execute_command', truncateForLog(maskSecrets(input.command), getLogPreviewChars()), agent);
    // This command's own process while it runs: a cancel must never act on the
    // stored pid, which is the member's execute_prompt run.
    let commandPid: number | undefined;
    const onPidCaptured = (pid: number) => {
      commandPid = pid;
      scope.info(`pid=${pid}`);
    };

  const memberShell = resolveCommandShell(agent);
  const { cmds, os: agentOs, shell: agentShell } = memberShell;
    // An explicit client cancel stops the command; a caller that went away
    // (session closed or evicted) does not -- the command runs on, bounded
    // by timeout_s / max_total_s, and its outcome is kept for member_detail.
    let detachedEnd: Pick<DetachedDispatch, 'outcome' | 'exitCode' | 'reason'> | undefined;
    const caller = watchCaller(extra, {
      onCancel: (reason) => {
        scope.warn(`cancelled (${reason}) -- stopping the command`);
        if (commandPid !== undefined) killMemberPid(agent, strategy, cmds, commandPid).catch(() => {});
      },
      onDisconnect: () => {
        scope.warn('MCP client disconnected -- the command continues on the member');
        markDetached(agent.id, 'execute_command', scope.getInv());
      },
    });
  try {


  // -- Block sec:// handles in run_from and restart_command --
  if (input.run_from && SEC_RE.test(input.run_from)) {
    return secretRefusal('E-SECRET-RAW-HANDLE', RAW_HANDLE_REFUSAL);
  }
  if (input.restart_command && SEC_RE.test(input.restart_command)) {
    return secretRefusal('E-SECRET-RAW-HANDLE', RAW_HANDLE_REFUSAL);
  }

  // -- Deny policy before any mint, so a refused command never runs a live secret's script --
  // Static and live alike. Placeholders are stripped first: a secret's name is not a network tool.
  if (usesNetworkTool(redactSecretTokens(input.command)) || usesNetworkTool(input.restart_command && redactSecretTokens(input.restart_command))) {
    const referenced = findSecretTokens(`${input.command}\n${input.restart_command ?? ''}`).map((t) => t.name);
    for (const name of new Set(referenced)) {
      const live = lookupLiveSecret(name);
      // A member it is not shared with gets that refusal from the resolve below.
      if (live) {
        if (liveSecretAllowsMember(live, agent.friendlyName) && live.network_policy === 'deny') return egressDenied(name);
        continue;
      }
      const stat = lookupServerSecretMeta(name);
      if (stat.status === 'ok' && stat.meta.network_policy === 'deny' && (stat.meta.allowedMembers === '*' || stat.meta.allowedMembers.includes(agent.friendlyName))) {
        return egressDenied(name);
      }
    }
  }

  // -- Resolve {{secret.NAME}} / legacy {{secure.NAME}} tokens --
  const tokenResult = await resolveSecretTokens(input.command, agentOs, agent.friendlyName, agentShell);
  if ('error' in tokenResult) return secretRefusal(tokenResult.code, tokenResult.error);

  const { resolved: resolvedCommand, credentials } = tokenResult;
  const legacyWarnings: string[] = [];
  if (tokenResult.legacyWarning) legacyWarnings.push(tokenResult.legacyWarning);

  // Also resolve tokens in restart_command (H1)
  let resolvedRestartCommand: string | undefined;
  if (input.restart_command) {
    const restartTokenResult = await resolveSecretTokens(input.restart_command, agentOs, agent.friendlyName, agentShell);
    if ('error' in restartTokenResult) return secretRefusal(restartTokenResult.code, restartTokenResult.error);
    resolvedRestartCommand = restartTokenResult.resolved;
    if (restartTokenResult.legacyWarning) legacyWarnings.push(restartTokenResult.legacyWarning);
    mergeCredentials(credentials, restartTokenResult.credentials);
  }

  // Everything to mask in what the member returns: the secrets of the command and
  // the member's stored auth env vars, which its commands have in their environment.
  const secrets = [...credentials.map((c) => c.plaintext), ...storedEnvSecrets(agent)];

  if (legacyWarnings.length > 0) {
    logWarn('execute_command', legacyWarnings.join('; '), agent);
  }

  // A secret migrated from the removed confirm policy: warned once, loudly, in
  // the fleet log and in this result.
  for (const cred of credentials) {
    const warning = cred.migratedFrom === 'confirm' ? migratedFromConfirmWarning(cred.name) : undefined;
    if (!warning) continue;
    logWarn('execute_command', warning, agent);
    legacyWarnings.push(warning);
  }

  // -- Network egress check for credentials with a deny policy --
  // command and restart_command (same credentials) are checked for network
  // tools AND git network subcommands.
  if (usesNetworkTool(resolvedCommand) || usesNetworkTool(resolvedRestartCommand)) {
    const denied = credentials.find((cred) => cred.network_policy === 'deny');
    if (denied) return egressDenied(denied.name);
  }

  const rawFolder = input.run_from ?? agent.workFolder;
  const folder = agent.agentType === 'local' ? resolveTilde(rawFolder) : rawFolder;


  // -- Long-running background task path --
  if (input.long_running) {
    if (input.max_total_s !== undefined) {
      return '[FAIL] max_total_s cannot be combined with long_running=true: a long_running task is a detached background task with no total time limit. Remove max_total_s, or run the command in the foreground (long_running=false).';
    }
    const agentOsVal = getAgentOS(agent);

    const longRunningOsWarning = (agentOsVal !== 'linux' && agentOsVal !== 'windows')
      ? `Note: Long-running tasks use a bash wrapper script designed for Linux. The member's OS is ${agentOsVal}, which may not support this feature.\n`
      : '';

    const taskId = 'task-' + Date.now().toString(36);
    registerTaskCredentials(taskId, credentials);
    // Every form of each substituted value is redacted by the wrapper before
    // task.log (the server-side task credentials do not survive a restart).
    const redactForms = knownSecretForms(credentials.map((c) => c.plaintext));

    // A live-secret git sign-in whose token is due is written again first.
    legacyWarnings.push(...await renewLiveVcsSignIns(agent));

    // The member's git credential helpers (src/services/vcs-git-env.ts),
    // inside the wrapper so the detached task inherits them, in the syntax
    // of the shell that runs the command (resolveCommandShell).
    // Read again: the sign-in may have been revoked while the renewal waited for its helper.
    const gitEnv = vcsGitEnvPrefix(getAgent(agent.id) ?? agent, cmds);

    const readyPollMs = launchReadyPollMs(input.timeout_s ?? 120);
    let launchCmd: string;
    if (agentOsVal === 'windows') {
      // Detached spawn via WMI (Invoke-CimMethod Win32_Process.Create): the
      // process is created under the WMI provider host's own session
      // (session 0), independent of the SSH session's job object -- a plain
      // background launch dies with the SSH channel on Windows (verified
      // live), so `nohup ... &`'s POSIX equivalent does not exist here.
      //
      // The launcher and the run.ps1 wrapper are PowerShell for every
      // Windows shell (Win32_Process.Create has no bash equivalent); the
      // `powershell -EncodedCommand <blob>` launch string is opaque to
      // whichever outer shell runs it. The COMMAND, though, runs in the
      // member's own shell (resolveCommandShell): under Invoke-Expression for
      // a PowerShell member, under Git Bash for a gitbash member -- the same
      // shell plain execute_command uses, and the one its secret escaping and
      // git env prefix were built for (apra-fleet-zbkk: running a bash
      // command under PowerShell failed to parse and the parse error echoed
      // the substituted secret into task.log).
      const bashTask = memberShell.posix;
      const wrapperScript = generateTaskWrapperWindows({
        taskId,
        command: bashTask ? gitEnv + commandInWorkFolder(memberShell, folder, resolvedCommand) : gitEnv + resolvedCommand,
        restartCommand: resolvedRestartCommand === undefined ? undefined
          : bashTask ? gitEnv + commandInWorkFolder(memberShell, folder, resolvedRestartCommand) : gitEnv + resolvedRestartCommand,
        maxRetries: input.max_retries ?? 3,
        activityIntervalSec: 300,
        redactForms,
        pieceForms: credentials.flatMap((c) => secretPieceSpellings(c.plaintext)),
        commandShell: bashTask ? 'bash' : 'powershell',
      });
      // Compressed: the launch is one command line, and Windows allows 32,767
      // characters, of which each one here costs almost three.
      const scriptB64 = gzipSync(Buffer.from(wrapperScript, 'utf-8'), { level: 9 }).toString('base64');
      const taskDir = `$env:USERPROFILE\\.fleet-tasks\\${taskId}`;
      const runPs1 = `${taskDir}\\run.ps1`;
      // $env:USERPROFILE is expanded HERE, in the launcher's environment, and
      // the absolute folder is handed to the wrapper: the WMI-started wrapper
      // gets the user's registry environment, whose USERPROFILE may differ, so
      // it must not resolve the folder itself (the launch would then wait for
      // a task.pid that appears elsewhere and report "did not start").
      //
      // A gitbash member's bash executable is resolved by the shell that runs
      // its plain commands (this launch string runs in it): the Git root's
      // bin\bash.exe, else that shell's own executable. The bash command cds
      // to the work folder itself, so the process starts in the task folder.
      const psCommandLine = `powershell -NoProfile -ExecutionPolicy Bypass -File "${runPs1}" -TaskDir "${taskDir}"`
        + (bashTask ? ' -BashExe "$bashExe"' : '');
      const encodedLaunch = wrapPowerShellEncoded([
        `New-Item -Path "${taskDir}" -ItemType Directory -Force | Out-Null`,
        ...(bashTask ? [
          '$bashExe = $null',
          `if ($env:FLEET_TASK_GIT_ROOT) { $c = Join-Path $env:FLEET_TASK_GIT_ROOT 'bin\\bash.exe'; if (Test-Path -LiteralPath $c) { $bashExe = $c } }`,
          'if (-not $bashExe -and $env:FLEET_TASK_BASH -and (Test-Path -LiteralPath $env:FLEET_TASK_BASH)) { $bashExe = $env:FLEET_TASK_BASH }',
          `if (-not $bashExe) { Write-Error "could not resolve the Git Bash executable that runs this member's commands"; exit 1 }`,
        ] : []),
        `$gz = New-Object IO.Compression.GZipStream((New-Object IO.MemoryStream(,[Convert]::FromBase64String('${scriptB64}'))), [IO.Compression.CompressionMode]::Decompress)`,
        `$file = [IO.File]::Create("${runPs1}"); try { $gz.CopyTo($file) } finally { $file.Dispose(); $gz.Dispose() }`,
        `$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "${escapeWindowsArg(psCommandLine)}"; CurrentDirectory = "${bashTask ? taskDir : escapeWindowsArg(folder)}" }`,
        `if ($result.ReturnValue -ne 0) { Write-Error "Win32_Process.Create failed with code $($result.ReturnValue)"; exit 1 }`,
        // Deliberately NOT the FLEET_PID: marker -- that label is matched by
        // ssh.ts's onPidCaptured regex, which arms killRemoteTree() to
        // taskkill this PID on inactivity/max-total/abort. $result.ProcessId
        // here is the detached run.ps1 task process itself (WMI-spawned to
        // survive SSH channel teardown), NOT the short-lived launcher/SSH
        // command process -- the process killRemoteTree exists to reap. If
        // this launch channel stalls after this line but before it closes,
        // matching FLEET_PID would kill the very task detachment protects.
        // The task's real PID is durably recorded in task.pid inside its own
        // task dir (written by the wrapper script itself; see
        // generateTaskWrapperWindows in task-wrapper.ts) and read from there
        // by monitor_task -- nothing reads this value off this channel, so
        // it exists solely as human-readable launch confirmation.
        `Write-Output "TASK_PID:$($result.ProcessId)"`,
        // Readiness: return only once the wrapper has started -- its task.pid
        // exists, or (a task fast enough to have already finished, which
        // deletes task.pid) its status.json no longer says running. Bounded;
        // on timeout the launched process is stopped and the launch fails.
        `$deadline = (Get-Date).AddMilliseconds(${readyPollMs})`,
        `$ready = $false`,
        `while ((Get-Date) -lt $deadline) { if (Test-Path "${taskDir}\\task.pid") { $ready = $true; break }; if ((Test-Path "${taskDir}\\status.json") -and ((Get-Content "${taskDir}\\status.json" -Raw) -notmatch '"status":"running"')) { $ready = $true; break }; Start-Sleep -Milliseconds 200 }`,
        `if (-not $ready) { Stop-Process -Id $result.ProcessId -Force -ErrorAction SilentlyContinue; Write-Error "task wrapper did not start within ${readyPollMs}ms (no task.pid in ${taskDir})"; exit 1 }`,
        `Write-Output "${TASK_READY_MARKER}"`,
      ].join('; '));
      // Runs in the member's bash (gitbash only): hands the launcher the
      // Windows paths of that bash's Git root and of its own executable.
      launchCmd = bashTask
        ? `FLEET_TASK_GIT_ROOT="$(cygpath -w / 2>/dev/null)" FLEET_TASK_BASH="$(cygpath -w "$BASH" 2>/dev/null)" ${encodedLaunch}`
        : encodedLaunch;
    } else {
      const wrapperScript = generateTaskWrapper({
        taskId,
        command: gitEnv + resolvedCommand,
        restartCommand: resolvedRestartCommand !== undefined ? gitEnv + resolvedRestartCommand : undefined,
        maxRetries: input.max_retries ?? 3,
        activityIntervalSec: 300,
        redactForms,
        pieceForms: credentials.flatMap((c) => secretPieceSpellings(c.plaintext)),
      });
      // Linux allows 128 KiB for one argument, so a wrapper with long secrets
      // (keys) goes compressed; any other one needs no gzip on the member.
      const plainB64 = Buffer.from(wrapperScript).toString('base64');
      const compress = plainB64.length > 64 * 1024;
      const scriptB64 = compress ? gzipSync(Buffer.from(wrapperScript), { level: 9 }).toString('base64') : plainB64;

      // Create task dir, decode + write wrapper script, chmod -- in the
      // FOREGROUND, so a failure there fails the launch (a trailing `&` on the
      // whole && chain used to background it and swallow the error). Only the
      // nohup launch itself is backgrounded; then a bounded poll waits for the
      // wrapper's task.pid (or a finished status.json -- the wrapper deletes
      // task.pid on completion) before printing the readiness marker.
      const d = `~/.fleet-tasks/${taskId}`;
      const pollIterations = Math.max(1, Math.ceil(readyPollMs / 200));
      launchCmd = cmds.wrapInWorkFolder(
        folder,
        // umask 077: run.sh embeds the resolved command (credentials included).
        `umask 077 && mkdir -p ${d} && ` +
        `printf '%s' '${scriptB64}' | base64 -d ${compress ? '| gzip -dc ' : ''}> ${d}/run.sh && ` +
        `chmod +x ${d}/run.sh || { echo "could not write the task wrapper to ${d}" >&2; exit 1; }; ` +
        `nohup bash ${d}/run.sh > /dev/null 2>&1 & ` +
        `FLEET_TASK_LAUNCH_PID=$!; echo "TASK_PID:$FLEET_TASK_LAUNCH_PID"; ` +
        `i=0; while [ "$i" -lt ${pollIterations} ]; do ` +
        `if [ -f ${d}/task.pid ] || { [ -f ${d}/status.json ] && ! grep -q '"status":"running"' ${d}/status.json; }; then echo ${TASK_READY_MARKER}; exit 0; fi; ` +
        `sleep 0.2; i=$((i+1)); done; ` +
        `kill "$FLEET_TASK_LAUNCH_PID" 2>/dev/null; echo "task wrapper did not start within ${readyPollMs}ms (no task.pid in ${d})" >&2; exit 1`,
      );
    }

    // Busy only while launching: the detached task's own progress is
    // monitor_task's to report, not the statusline's.
    noteDetachedTask(agent.id);
    const releaseBusy = markBusy(agent.id);
    try {
      const timeoutMs = (input.timeout_s ?? 120) * 1000;
      const launchResult = await strategy.execCommand(launchCmd, timeoutMs, undefined, onPidCaptured);
      touchAgent(agent.id);
      releaseBusy();
      // A launch counts only when the script exited 0 AND printed the
      // readiness marker (printed after task.pid appeared). Anything else --
      // a nonzero exit, a Win32_Process.Create failure, a wrapper that never
      // started -- is a typed launch failure, never a task_id success text.
      if (!launchSucceeded(launchResult)) {
        const raw = (launchResult.stderr || '').trim() || (launchResult.stdout || '').trim()
          || `launch command exited with code ${launchResult.code} without confirming the task started`;
        // Redact credential values from any surfaced launch output (H2).
        const detail = capForLog(redactOutput(raw, secrets));
        scope.fail(`launch exit=${launchResult.code}`);
        return execFailureResult(
          `Failed to launch task on "${agent.friendlyName}" (exit ${launchResult.code}): the task did not start.\n${detail}`,
          'launch_failed',
          detail,
        );
      }
      // A running task keeps its member's live-secret git sign-ins renewed by a timer
      // until monitor_task sees it end, or the timer finds the wrapper gone.
      const aliveCmd = taskAliveCommand(taskId, agentOsVal === 'windows');
      beginLiveVcsTask(agent.id, taskId, async () => (await strategy.execCommand(aliveCmd, 10000)).stdout.trim() !== 'dead');
      const legacySuffix = legacyWarnings.length > 0 ? `\n${legacyWarnings.join('\n')}` : '';
      return `${longRunningOsWarning}Task launched: task_id=${taskId}\nUse monitor_task to track progress.${legacySuffix}`;
    } catch (err: any) {
      const isOffline = agent.agentType !== 'local' && !!(err.message && /ssh|network|econnrefused|ehostunreach|connection timed out/i.test(err.message));
      releaseBusy(isOffline ? 'offline' : 'idle');
      const message = redactOutput(String(err?.message ?? err), secrets);
      return execFailureResult(`Failed to launch task on "${agent.friendlyName}": ${message}`, classifyExecFailure(err), message);
    } finally {
      releaseBusy();
    }
  }

  // -- Regular (synchronous) command path --
  // wrapPidCapture lets a timed-out ssh.ts/strategy.ts execCommand recover a
  // PID to tree-kill (apra-fleet-kwx precedent) -- without it, a command with
  // no PID protocol of its own (unlike a provider launch) leaves the remote
  // process running forever past the timeout, since ssh has no local child
  // handle to fall back on the way LocalStrategy does.
  //
  // POSIX members: the user command is passed to the wrapper as DATA
  // (`eval '<single-quoted command>'`), never spliced in as raw syntax.
  // Splicing it into `{ cd ... && CMD; } & ...` broke any command whose
  // last token cannot be followed by `; }` on the same line -- a heredoc
  // at the end (its terminator line became `EOF; } & ...`), a trailing
  // `&`, `;`, `|`, `&&`, `#` comment, or an empty command -- and made `cd`
  // cover only the first `&`-separated list. eval is a builtin, so it adds
  // no process layer: FLEET_PID is still the parent of the user's
  // processes. PowerShell members are unchanged.
  const wrapped = cmds.wrapPidCapture(commandInWorkFolder(memberShell, folder, resolvedCommand));

  // A git sign-in whose token came from a live secret is written again before the
  // command builds its git environment, and while it runs (a failure only warns).
  legacyWarnings.push(...await renewLiveVcsSignIns(agent));
  const endLiveVcs = beginLiveVcsDispatch(agent.id);

  // Mark agent as busy in statusline; released on every exit path below.
  const releasePlainBusy = markBusy(agent.id);
  const releaseBusy = (status?: string) => { releasePlainBusy(status); endLiveVcs(); };

  // Stored auth env vars travel in an owner-only file the command loads and
  // deletes -- never as inline values on the member's command line.
  let stagedEnvPath: string | null = null;
  let stagedEnvConsumed = false;
  let storedEnvNotDelivered = false;
  try {
    // The stored env vars are AMBIENT for execute_command (the command did not
    // ask for them, unlike {{secret.NAME}}), so a member that cannot receive
    // them safely (relay, SFTP disabled) still runs the command -- without
    // them, never inline -- and the result says so with the remedy.
    let staged: StagedAuthEnv = { prefix: '', path: null };
    try {
      staged = await stageAuthEnv(agent);
    } catch (err) {
      if (!(err instanceof SecretDeliveryError)) throw err;
      storedEnvNotDelivered = true;
      legacyWarnings.push(`[WARN] Ran WITHOUT the member's stored credential env vars: ${err.message}`);
      logWarn('execute_command', 'stored env vars not delivered (secret_delivery_unavailable)', agent);
    }
    stagedEnvPath = staged.path;
    const timeoutMs = (input.timeout_s ?? 120) * 1000;
    // The member's git credential helpers are registered for this one command
    // through its environment (src/services/vcs-git-env.ts).
    const maxTotalMs = input.max_total_s !== undefined ? input.max_total_s * 1000 : undefined;
    // Read again: the sign-in may have been revoked while the renewal waited for its helper.
    const result = await strategy.execCommand(vcsGitEnvPrefix(getAgent(agent.id) ?? agent, cmds) + staged.prefix + wrapped, timeoutMs, maxTotalMs, onPidCaptured);
    stagedEnvConsumed = result.code === 0;
    detachedEnd = { outcome: result.code === 0 ? 'ok' : 'failed', exitCode: result.code };
    touchAgent(agent.id); // T7: idle manager resets its timer via touchAgent

    // Redact credential values from output, each stream on its own, so a
    // programmatic caller reading structuredContent never sees a secret that
    // the text channel would have masked. Whether to look for pieces is one
    // decision for both: the error may be on one stream and a piece on the other.
    const { stdout: redactedStdout, stderr: redactedStderr } = maskResult({ ...result, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }, secrets);
    const parts: string[] = [];
    if (redactedStdout) parts.push(redactedStdout);
    if (redactedStderr) parts.push(`[stderr]\n${redactedStderr}`);
    const output = parts.join('\n') || '(no output)';

    releaseBusy();

    // Log command output under a dedicated tag so `watch` can surface it (the
    // fleet log is watch's source; short-command stdout is otherwise not
    // persisted anywhere). Capped to protect the log from huge outputs.
    if (output && output !== '(no output)') {
      logLine('command_output', capForLog(output), agent, scope.getInv());
    }

    if (result.code !== 0) scope.fail(`exit=${result.code}`);
    else scope.ok(`exit=0`);

    // The `Exit code: N\n<output>` text stays for human/LLM-facing display
    // (agents that dispatch execute_command conversationally read this
    // directly, per the fleet skill's dispatch rules) -- structuredContent is
    // an ADDITIVE machine-readable channel alongside it, not a replacement.
    // Programmatic callers (e.g. FleetWorkflow.command()) should prefer
    // structuredContent.stdout over scraping/stripping the text prefix.
    const legacySuffix = legacyWarnings.length > 0 ? `\n${legacyWarnings.join('\n')}` : '';
    return {
      text: (result.code === 0 ? `Exit code: 0\n${output}` : `Exit code: ${result.code}\n${output}`) + legacySuffix,
      structuredContent: { exitCode: result.code, stdout: redactedStdout, stderr: redactedStderr, ...(storedEnvNotDelivered ? { storedEnvNotDelivered: 'secret_delivery_unavailable' as const } : {}) },
    };
  } catch (err: any) {
    const isOffline = agent.agentType !== 'local' && !!(err.message && /ssh|network|econnrefused|ehostunreach|connection timed out/i.test(err.message));
    releaseBusy(isOffline ? 'offline' : 'idle');
    detachedEnd = { outcome: 'failed', reason: classifyExecFailure(err) };
    // A transport error can carry member output (a relayed error does).
    const message = redactOutput(String(err?.message ?? err), secrets);
    scope.abort(message);
    return execFailureResult(`Failed to execute command on "${agent.friendlyName}": ${message}`, classifyExecFailure(err), message);
  } finally {
    releaseBusy();
    commandPid = undefined; // ended: the member may reuse the pid
    // The prefix deletes the file once loaded; a failed/aborted run may not
    // have reached it.
    if (stagedEnvPath && !stagedEnvConsumed) await removeMemberSecretFile(agent, stagedEnvPath);
  }
} finally {
  caller.detach();
  if (caller.detached()) {
    const end = detachedEnd;
    finishDetached(agent.id, 'execute_command', scope.getInv(), end ?? {});
    logLine('execute_command', `caller had disconnected; command ended: ${end?.outcome ?? 'no result'}${end?.exitCode !== undefined ? ` exit=${end.exitCode}` : ''}${end?.reason ? ` reason=${end.reason}` : ''}`, agent, scope.getInv());
  }
}
}
