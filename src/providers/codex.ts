import type { ProviderAdapter, PromptOptions, ParsedResponse, UsageLimitSignal, WorkspaceTrustExecFn, EnsureWorkspaceTrustedResult, SessionIdStrategy, ExecTimeoutSource, TargetOS } from './provider.js';
import { defaultUsageLimitSignal } from './provider.js';
import type { LlmProvider, SSHExecResult } from '../types.js';
import { taskInstruction } from '../utils/task-instruction.js';
import type { PromptErrorCategory } from '../utils/prompt-errors.js';
import { escapeDoubleQuoted } from '../os/os-commands.js';
import type { MemberShell } from '../os/os-commands.js';
import { transformAgentForCodex } from '../cli/agent-transform.js';

// Known exception: Codex CLI cannot take a caller-supplied session ID.
// It uses a positional 'resume' keyword; session discovery relies on the mtime-scan
// fallback in find-log-file.ts. This is intentionally not changed by the session-id fix.
export class CodexProvider implements ProviderAdapter {
  readonly name: LlmProvider = 'codex';
  readonly processName = 'codex';
  readonly authEnvVar = 'OPENAI_API_KEY';
  readonly credentialPath = '~/.codex/';
  readonly instructionFileName = 'AGENTS.md';

  cliCommand(args: string): string {
    return `codex ${args}`;
  }

  versionCommand(): string {
    return 'codex --version 2>&1';
  }

  // `shell` is intentionally unused: no windows branch exists here -- `npm
  // install -g` runs unchanged from any shell (apra-fleet-7dir.2.7: named
  // here as an adapter needing no per-shell variant, not skipped silently).
  installCommand(os: 'linux' | 'macos' | 'windows', _shell?: MemberShell): string {
    if (os === 'macos') {
      return 'brew install --cask codex';
    }
    return 'npm install -g @openai/codex';
  }

  updateCommand(): string {
    return 'npm update -g @openai/codex';
  }

  buildPromptCommand(opts: PromptOptions): string {
    const { folder, promptFile, sessionId, resuming, unattended, model, inv, agentName } = opts;
    const escapedFolder = escapeDoubleQuoted(folder);
    let instruction = taskInstruction(`${promptFile} in the current directory`, !!(resuming && sessionId));
    if (agentName) {
      instruction = `${this.roleInstruction(agentName)} ${instruction}`;
    }
    if (inv) {
      instruction = `[${inv}] ${instruction}`;
    }
    let cmd = `cd "${escapedFolder}" && codex exec "${escapeDoubleQuoted(instruction)}" --json`;
    if (sessionId) {
      cmd += ' resume';
    }
    const permFlag = this.resolvePermissionFlag(unattended);
    if (permFlag) cmd += ` ${permFlag}`;
    if (model) {
      cmd += ` --model "${escapeDoubleQuoted(model)}"`;
    }
    return cmd;
  }

  skipPermissionsFlag(): string {
    return '--sandbox danger-full-access --ask-for-approval never';
  }

  permissionModeAutoFlag(): string | null {
    return '--ask-for-approval auto-edit';
  }

  resolvePermissionFlag(unattended: false | 'auto' | 'dangerous' | undefined): string {
    if (unattended === 'auto') return this.permissionModeAutoFlag() ?? '';
    if (unattended === 'dangerous') return this.skipPermissionsFlag();
    return '';
  }

  /**
   * Codex emits NDJSON: one JSON event per state change.
   * Parse all events, extract final result from last meaningful event.
   */
  parseResponse(result: SSHExecResult): ParsedResponse {
    const raw = result.stdout.trim();
    const lines = raw.split('\n').filter(l => l.trim().startsWith('{'));
    let lastResult = '';
    let isError = result.code !== 0;

    for (const line of lines) {
      try {
        const event = JSON.parse(line);
        if (event.type === 'message' && event.role === 'assistant' && event.content) {
          const text = Array.isArray(event.content)
            ? event.content.filter((c: { type: string }) => c.type === 'output_text').map((c: { text: string }) => c.text).join('')
            : String(event.content);
          if (text) lastResult = text;
        }
        if (event.type === 'item.completed' && event.item?.type === 'agent_message'
          && typeof event.item.text === 'string' && event.item.text) {
          lastResult = event.item.text;
        }
        if (event.type === 'error') {
          isError = true;
          lastResult = event.message ?? event.error ?? lastResult;
        }
      } catch {
        // skip malformed lines
      }
    }

    return {
      result: lastResult || raw,
      sessionId: undefined,
      isError,
      raw,
      usage: undefined,
    };
  }

  // apra-fleet-hzeb.1: Codex has no distinct usage-limit event surface, so key off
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

  // apra-fleet-25yl.2.1: LOAD-BEARING. resolveSessionLogDir() below returns
  // null, so the StallDetector has no log to poll for a Codex dispatch and the
  // exec-level rolling timer is Codex's ONLY stall signal. Decoupling it here
  // would not "relax" stall detection for Codex, it would remove it. Do not
  // flip this to 'total_ceiling' without first giving Codex a pollable
  // transcript path.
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
    return 'resume';
  }

  modelTiers(): Record<'cheap' | 'standard' | 'premium', string> {
    return {
      cheap: 'gpt-5.4-mini',
      standard: 'gpt-5.4',
      premium: 'gpt-5.4',
    };
  }

  modelForTier(tier: 'cheap' | 'standard' | 'premium'): string {
    if (tier === 'cheap') return 'gpt-5.4-mini';
    return 'gpt-5.4';
  }

  modelFlag(model: string): string {
    return `--model "${escapeDoubleQuoted(model)}"`;
  }

  agentDirectories(agentName: string): { project: string; home: string } {
    // Codex custom agents are TOML (see transformAgentForCodex).
    const rel = `.codex/agents/${agentName}.toml`;
    return { project: rel, home: rel };
  }

  /**
   * `codex exec` cannot start a session as a custom agent (there is no
   * --agent flag; custom agents are only spawned as subagents), so a role
   * dispatch tells the session to load the role file itself, from the same
   * two places agentDirectories() names: the project's .codex/agents/, then
   * the Codex home. The name goes into a shell argument, so only plain names
   * are accepted.
   */
  roleInstruction(agentName: string): string {
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(agentName)) {
      throw new Error(`Codex agent name "${agentName}" is not a plain name (letters, digits, '.', '_', '-')`);
    }
    return `You are the ${agentName} agent for this whole task. Before anything else, read your role file:`
      + ` .codex/agents/${agentName}.toml in the current directory if it exists, otherwise agents/${agentName}.toml`
      + ` in your Codex home directory (the CODEX_HOME directory, or .codex in the user's home directory).`
      + ` Follow its developer_instructions as your own instructions.`;
  }

  transformAgent(content: string, relPath: string): string {
    // Same transform the local install uses for this provider, so remote == local.
    return transformAgentForCodex(content, relPath);
  }

  agentNameFlag(_agentName: string): string {
    return '';
  }

  classifyError(output: string): PromptErrorCategory {
    if (/not logged in|unauthorized|\b401\b|authentication_error|expired.*token|invalid.*api.*key/i.test(output)) {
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
    return ['.codex/config.toml'];
  }

  composePermissionConfig(role: 'doer' | 'reviewer', _allow: string[] = []): Array<Record<string, unknown> | string> {
    const approvalMode = role === 'doer' ? 'full-auto' : 'suggest';
    const networkAccess = role === 'doer';
    const toml = [
      `[agent]`,
      `approval_mode = "${approvalMode}"`,
      ``,
      `[sandbox]`,
      `enabled = true`,
      `network = ${networkAccess}`,
      ``,
    ].join('\n');
    return [toml];
  }

  supportsOAuthCopy(): boolean {
    return false;
  }

  supportsApiKey(): boolean {
    return true;
  }

  oauthCredentialFiles(): Array<{ localPath: string; remotePath: string }> | null {
    return null; // Codex uses API key only, no OAuth credential files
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
    // Codex on Windows is typically an npm-based .cmd script.
    // Use direct shell execution to ensure resolution, while emitting PID immediately.
    return `${setupCmd}Write-Output "FLEET_PID:$pid"; ${filePath} ${argList}`;
  }

  jsonOutputFlag(): string {
    return '--json';
  }

  headlessInvocation(promptLiteral: string): string {
    return `exec "${promptLiteral}"`;
  }

  async ensureWorkspaceTrusted(_workFolder: string, _execCommand: WorkspaceTrustExecFn, _agentOs?: 'linux' | 'macos' | 'windows', _shell?: MemberShell): Promise<EnsureWorkspaceTrustedResult> {
    // apra-fleet-eft.40 was scoped to the Claude workspace-trust gate (see the
    // provider-trust-matrix note on the parent bug); Codex was not part of that
    // investigation and no equivalent per-project trust gate is known. No-op until a
    // Codex-specific gate is live-verified.
    return { seeded: false, detail: 'codex: no known per-project trust gate' };
  }
}

