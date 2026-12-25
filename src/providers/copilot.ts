import type { ProviderAdapter, PromptOptions, ParsedResponse, UsageLimitSignal, WorkspaceTrustExecFn, EnsureWorkspaceTrustedResult, SessionIdStrategy, ExecTimeoutSource, TargetOS } from './provider.js';
import { defaultUsageLimitSignal } from './provider.js';
import type { LlmProvider, SSHExecResult } from '../types.js';
import { taskInstruction } from '../utils/task-instruction.js';
import type { PromptErrorCategory } from '../utils/prompt-errors.js';
import { escapeDoubleQuoted } from '../os/os-commands.js';
import type { MemberShell } from '../os/os-commands.js';
import { logWarn } from '../utils/log-helpers.js';
import { transformAgentForClaude } from '../cli/agent-transform.js';
import { claudeProcessKillDenyRules } from '../services/process-kill-rules.js';

// Known exception: Copilot CLI cannot take a caller-supplied session ID.
// It uses --continue (no ID); session discovery relies on the mtime-scan fallback
// in find-log-file.ts. This is intentionally not changed by the session-id fix.
export class CopilotProvider implements ProviderAdapter {
  readonly name: LlmProvider = 'copilot';
  readonly processName = 'copilot';
  readonly authEnvVar = 'COPILOT_GITHUB_TOKEN';
  readonly credentialPath = '~/.copilot/';
  readonly instructionFileName = 'COPILOT.md';

  cliCommand(args: string): string {
    return `copilot ${args}`;
  }

  versionCommand(): string {
    return 'copilot --version 2>&1';
  }

  // `shell` is intentionally unused: `winget install ...` is a plain exe
  // invocation with no PowerShell-only syntax, so it runs unchanged whether
  // the member's registered shell is gitbash or PowerShell
  // (apra-fleet-7dir.2.7 -- named here as a windows-branch adapter that needs
  // no per-shell variant, not skipped silently).
  installCommand(os: 'linux' | 'macos' | 'windows', _shell?: MemberShell): string {
    if (os === 'macos') {
      return 'brew install --cask copilot';
    }
    if (os === 'windows') {
      return 'winget install GitHub.CopilotCLI';
    }
    return 'curl -fsSL https://gh.io/copilot-install | bash';
  }

  updateCommand(): string {
    return 'copilot update';
  }

  buildPromptCommand(opts: PromptOptions): string {
    const { folder, promptFile, sessionId, resuming, unattended, model, inv } = opts;
    const escapedFolder = escapeDoubleQuoted(folder);
    let instruction = taskInstruction(`${promptFile} in the current directory`, !!(resuming && sessionId));
    if (inv) {
      instruction = `[${inv}] ${instruction}`;
    }
    let cmd = `cd "${escapedFolder}" && copilot -p "${instruction}" --format json`;
    if (sessionId) {
      cmd += ' --continue';
    }
    // Copilot CLI does not support unattended permission flags
    this.resolvePermissionFlag(unattended);
    if (model) {
      cmd += ` --model "${escapeDoubleQuoted(model)}"`;
    }
    return cmd;
  }

  skipPermissionsFlag(): string {
    return '--allow-all-tools';
  }

  permissionModeAutoFlag(): string | null {
    logWarn('copilot', "WARNING: unattended='auto' is not supported for Copilot — member will run interactively");
    return null;
  }

  resolvePermissionFlag(unattended: false | 'auto' | 'dangerous' | undefined): string {
    if (unattended === 'auto' || unattended === 'dangerous') {
      logWarn('copilot', `WARNING: unattended='${unattended}' is not supported for Copilot — member will run interactively`);
    }
    return '';
  }

  parseResponse(result: SSHExecResult): ParsedResponse {
    const raw = result.stdout.trim();
    try {
      const parsed = JSON.parse(raw);
      return {
        result: parsed.result ?? parsed.response ?? raw,
        sessionId: undefined,  // Copilot uses --continue (no ID), store boolean in registry
        isError: result.code !== 0,
        raw,
        usage: undefined,
      };
    } catch {
      return {
        result: raw,
        sessionId: undefined,
        isError: result.code !== 0,
        raw,
        usage: undefined,
      };
    }
  }

  // apra-fleet-hzeb.1: Copilot has no distinct usage-limit event surface, so key off
  // the raw output using the shared quota detector (guessed resume window).
  // A successful dispatch (code 0 and !isError) must NEVER be classified as a
  // usage limit, even if stdout transcripts happen to mention 429 in token metrics.
  detectUsageLimit(result: SSHExecResult, parsed: ParsedResponse): UsageLimitSignal | null {
    if (result.code === 0 && !parsed.isError) return null;
    return defaultUsageLimitSignal(result.stderr || (parsed.isError ? parsed.result : ''));
  }

  supportsResume(): boolean {
    return true;
  }

  supportsMaxTurns(): boolean {
    return false;
  }

  sessionIdStrategy(): SessionIdStrategy {
    return { type: 'provider-minted' };
  }

  // apra-fleet-25yl.2.1: 'inactivity_timeout' here means PRESERVE CURRENT
  // BEHAVIOUR, not "the exec channel is a proven mid-turn signal for Copilot".
  // Copilot was deliberately left out of scope for the per-provider decoupling:
  // resolveSessionLogDir() below returns null, so it has no file-side signal
  // either way, and that gap is tracked as its own separate work item. Changing
  // this value is a behaviour change for Copilot -- do it there, not casually
  // here.
  execTimeoutSource(): ExecTimeoutSource {
    return 'inactivity_timeout';
  }

  resolveSessionLogPath(_sessionId: string, _workFolder: string, _homeDir?: string | null, _targetOs?: TargetOS): string {
    return '';
  }

  resolveSessionLogDir(_workFolder: string, _homeDir?: string | null, _targetOs?: TargetOS): string | null {
    return null;
  }

  resumeFlag(_sessionId?: string): string {
    return '--continue';
  }

  modelTiers(): Record<'cheap' | 'standard' | 'premium', string> {
    return {
      cheap: 'claude-haiku-4-5',
      standard: 'claude-sonnet-4-5',
      premium: 'claude-opus-4-5',
    };
  }

  modelForTier(tier: 'cheap' | 'standard' | 'premium'): string {
    if (tier === 'cheap') return 'claude-haiku-4-5';
    if (tier === 'standard') return 'claude-sonnet-4-5';
    return 'claude-opus-4-5';
  }

  modelFlag(model: string): string {
    return `--model "${escapeDoubleQuoted(model)}"`;
  }

  agentDirectories(agentName: string): { project: string; home: string } {
    const rel = `.copilot/agents/${agentName}.md`;
    return { project: rel, home: rel };
  }

  transformAgent(content: string, relPath: string): string {
    // Same resolver the local install uses for this provider, so remote == local.
    return transformAgentForClaude(content, relPath);
  }

  agentNameFlag(_agentName: string): string {
    return '';
  }

  classifyError(output: string): PromptErrorCategory {
    if (/not logged in|unauthorized|\b401\b|authentication_error|expired.*token|permission_error|invalid.*token/i.test(output)) {
      return 'auth';
    }
    if (/\b500\b|\b502\b|\b503\b|internal server error|api_error/i.test(output)) {
      return 'server';
    }
    if (/\b429\b|\b529\b|overloaded|rate limit|quota/i.test(output)) {
      return 'overloaded';
    }
    return 'unknown';
  }

  permissionConfigPaths(): string[] {
    return ['.github/copilot/settings.local.json'];
  }

  composePermissionConfig(role: 'doer' | 'reviewer', allow: string[] = []): Array<Record<string, unknown> | string> {
    // Process-killing commands are denied for every role, in the same
    // Claude-form rules this file's allow list carries. They reduce, but
    // cannot rule out, a role killing processes it did not start.
    const killDeny = claudeProcessKillDenyRules();
    if (role === 'doer') {
      const config: Record<string, unknown> = { 'allow-all-tools': true };
      config.tools = allow.length > 0 ? { allow, deny: killDeny } : { deny: killDeny };
      return [config];
    }
    // reviewer: read + feedback only
    const reviewerAllow = allow.length > 0
      ? allow
      : ['read_file', 'list_files', 'search_files', 'run_tests'];
    return [{
      'allow-all-tools': false,
      tools: {
        allow: reviewerAllow,
        deny: ['write_file', 'edit_file', 'run_command', ...killDeny],
      },
    }];
  }

  supportsOAuthCopy(): boolean {
    return false;
  }

  supportsApiKey(): boolean {
    return true;
  }

  oauthCredentialFiles(): Array<{ localPath: string; remotePath: string }> | null {
    return null; // Copilot uses GitHub token only, no OAuth credential files
  }

  oauthSettingsMerge(): Record<string, unknown> | null {
    return null;
  }

  oauthEnvVarsToUnset(): string[] {
    return [];
  }

  authEnvVarForToken(_token: string): string {
    return this.authEnvVar;
  }



  wrapWindowsPrompt(setupCmd: string, filePath: string, argList: string, _sessionId?: string, _model?: string): string {
    // For native binaries on Windows, shell-based wrapping ensures reliable output redirection
    // while still allowing for tree-based process termination via the shell PID.
    return `${setupCmd}Write-Output "FLEET_PID:$pid"; ${filePath} ${argList}`;
  }

  jsonOutputFlag(): string {
    return '--format json';
  }

  headlessInvocation(promptLiteral: string): string {
    return `-p "${promptLiteral}"`;
  }

  async ensureWorkspaceTrusted(_workFolder: string, _execCommand: WorkspaceTrustExecFn, _agentOs?: 'linux' | 'macos' | 'windows', _shell?: MemberShell): Promise<EnsureWorkspaceTrustedResult> {
    // apra-fleet-eft.40 was scoped to the Claude workspace-trust gate (see the
    // provider-trust-matrix note on the parent bug); Copilot was not part of that
    // investigation and no equivalent per-project trust gate is known. No-op until a
    // Copilot-specific gate is live-verified.
    return { seeded: false, detail: 'copilot: no known per-project trust gate' };
  }
}

