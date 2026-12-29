import type { ProviderAdapter, PromptOptions, ParsedResponse, ParseResponseContext, ComposePermissionOptions, PermissionDenial, PermissionDenialItem, UsageLimitSignal, MemberMcpSyncContext, MemberMcpSyncResult, WorkspaceTrustExecFn, EnsureWorkspaceTrustedResult, SessionIdStrategy, ExecTimeoutSource, TargetOS, ModelCatalogEntry, InvalidModelRejection } from './provider.js';
import { joinForOS, resolveHomeDir, defaultUsageLimitSignal, suggestedGrantsForDenial } from './provider.js';
import type { LlmProvider, SSHExecResult, Agent } from '../types.js';
import { taskInstruction } from '../utils/task-instruction.js';
import type { PromptErrorCategory } from '../utils/prompt-errors.js';
import { classifyPromptError } from '../utils/prompt-errors.js';
import { escapeDoubleQuoted } from '../os/os-commands.js';
import type { MemberShell } from '../os/os-commands.js';
import { wrapPowerShellEncoded } from '../os/windows.js';
import { stripAnsi } from '../utils/ansi.js';
import { logWarn } from '../utils/log-helpers.js';
import { getModelOverride } from '../services/user-config.js';
import { transformAgentForAgy } from '../cli/agent-transform.js';
import { MEMBER_ALLOWED_TOOLS, MEMBER_DENIED_TOOLS } from '../services/member-tool-allowlist.js';
import { agyProcessKillDenyRules } from '../services/process-kill-rules.js';
import {
  agyMemberDenyRules,
  joinMemberPath,
  pruneLegacyMcpInMemberFile,
  readMemberJson,
  writeMemberJson,
  writeSecretBearingConfig,
  MemberConfigNotJsonError,
  MEMBER_MCP_SERVER_NAME,
} from '../services/member-config-io.js';
import { isPosixShell } from '../utils/agent-helpers.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/**
 * SINGLE source of truth for AGY's tier -> model mapping, keyed by the STABLE
 * slug ids `agy models` prints in its first column (verified accepted by
 * `agy --model <slug>` on 1.2.8).
 *
 * This used to be two maps that drifted: display names ("Gemini 3.5 Flash
 * (Medium)") for dispatch and slugs ("gemini-3.5-flash-lite") for
 * modelTiers()/modelForTier(). Both catalogs went stale, and because the doer
 * runs on the CHEAP tier, EVERY doer dispatch in an agy sprint came back as
 *   invalid model selection (--model "Gemini 3.5 Flash (Medium)"): model ...
 *   is not recognized as a known model or custom model in settings
 * -- which the engine then reported as unparseable structured output, three
 * rounds in a row, with no code ever written. Slugs are preferred over display
 * names precisely because they are the stable identifier, and keeping ONE map
 * removes the drift that caused this.
 *
 * agy's catalog still changes under us, so a stale slug is not fatal:
 * detectInvalidModel lets execute_prompt retry once on the first model `agy
 * models` lists (agy lists its best model first) and say so loudly, and
 * register_member/update_member check model_tiers against `agy models`.
 */
export const AGY_MODEL_FOR_TIER: Record<'cheap'|'standard'|'premium', string> = {
  cheap:    'gemini-4-hydrogen-medium',
  standard: 'gemini-4-neon-high',
  premium:  'gemini-4-neon-xhigh',
};

/**
 * Parses `agy models` output: one model per line, slug first, then the display
 * name after whitespace (agy prints a tab), best model first. Lines whose first column is not
 * a lowercase slug (headers, banners) or that has no separator (a bare word) are skipped.
 */
export function parseAgyModelList(output: string): ModelCatalogEntry[] {
  const entries: ModelCatalogEntry[] = [];
  for (const rawLine of stripAnsi(output).split(/\r?\n/)) {
    const line = rawLine.trim();
    const m = line.match(/^([a-z0-9]+(?:[._-][a-z0-9]+)+)(?:\s+(\S.*))?$/);
    if (!m) continue;
    entries.push(m[2] ? { id: m[1], displayName: m[2].trim() } : { id: m[1] });
  }
  return entries;
}

const AGY_INVALID_MODEL_RE = /^\s*(?:error:\s*)?invalid model selection \(--model "([^"]*)"[^\n]*?\):[^\n]*not recognized as a known model/;

/**
 * Recognises agy's unknown-model rejection, e.g.
 *   invalid model selection (--model "X" --effort ""): model X is not recognized
 *   as a known model or custom model in settings
 *   Available models:
 *     Gemini 4 Neon (High)
 *     ...
 * The text must START with the rejection, so a reply that merely quotes it is
 * not mistaken for one. The available list carries display names, not slugs.
 */
export function detectAgyInvalidModelText(text: string): InvalidModelRejection | null {
  const clean = stripAnsi(text).replace(/\r/g, '');
  const m = clean.match(AGY_INVALID_MODEL_RE);
  if (!m) return null;
  const availableNames: string[] = [];
  const lines = clean.split('\n');
  const start = lines.findIndex(l => /^\s*Available models:\s*$/.test(l));
  let endLine = lines.length;
  if (start !== -1) {
    endLine = start + 1;
    for (; endLine < lines.length; endLine++) {
      const t = lines[endLine].trim();
      if (!t || /^FLEET_[A-Z_]+/.test(t) || t.startsWith('{')) break;
      availableNames.push(t);
    }
  } else {
    endLine = 1;
  }
  return {
    requestedModel: m[1] || undefined,
    availableNames,
    message: lines.slice(0, endLine).join('\n').trim(),
  };
}

// Paths to the fleet-installed agy helper scripts on the member machine.
// Unix (bash): uses $HOME; Windows (PowerShell): uses $env:USERPROFILE.
const SCRIPTS_UNIX = '$HOME/.apra-fleet/scripts';
const SCRIPTS_WIN  = '$env:USERPROFILE\\.apra-fleet\\scripts';

/**
 * Set to '1' in the environment of every agy process fleet starts, so that a
 * hook agy runs can tell a dispatched session from one a person opened. agy has
 * no variable of its own for that. The fleet-kb SessionStart hook reads it
 * (plugins/claude-code/fleet-kb/hooks/session-start.mjs, same name there) and
 * then prints nothing. No install step reads it, so an `apra-fleet install` run
 * inside a dispatched session leaves the user's KB switches alone.
 */
export const AGY_DISPATCH_ENV = 'APRA_FLEET_DISPATCHED';

/**
 * Wrap a JavaScript snippet for remote node execution across member operating systems.
 * On Windows, wraps as PowerShell here-string encoded in base64 (-EncodedCommand)
 * targeting `node --input-type=commonjs -` so that no outer shell (PowerShell,
 * cmd.exe, or MSYS2/Git Bash) can re-parse or unescape backslashes, quotes, or
 * regexes in the script.
 * On POSIX (Linux/macOS), delivers via verbatim heredoc to `node --input-type=commonjs -`.
 * Passing `--input-type=commonjs` explicitly prevents Node 22+ from treating stdin as TypeScript.
 */
export function buildAgyNodeCommand(
  jsCode: string,
  agentOs: 'linux' | 'macos' | 'windows' = 'linux',
  eofMarker = 'FLEET_NODE_EOF',
): string {
  if (agentOs === 'windows') {
    const psScript = `$code = @'\n${jsCode}\n'@\n$code | node --input-type=commonjs -`;
    return wrapPowerShellEncoded(psScript);
  }
  return `cat << '${eofMarker}' | node --input-type=commonjs -\n${jsCode}\n${eofMarker}`;
}

export class AgyProvider implements ProviderAdapter {
  readonly name: LlmProvider = 'agy';
  readonly processName = 'agy';
  readonly authEnvVar = 'ANTIGRAVITY_API_KEY';
  readonly credentialPath = '~/.gemini/antigravity-cli/settings.json';
  readonly instructionFileName = 'AGY.md';

  cliCommand(args: string): string {
    return `agy ${args}`;
  }

  versionCommand(): string {
    return 'agy --version 2>&1';
  }

  installCommand(os: 'linux' | 'macos' | 'windows', shell?: MemberShell): string {
    if (os === 'windows') {
      // A gitbash member's command strings run in bash directly
      // (apra-fleet-7dir.2.4/2.7) -- route through the same base64
      // -EncodedCommand envelope every other Windows-targeting PowerShell
      // invocation in this codebase uses, instead of the raw `powershell
      // -Command "..."` form.
      if (shell === 'gitbash') {
        return wrapPowerShellEncoded('irm https://antigravity.google/cli/install.ps1 | iex');
      }
      return 'powershell -Command "irm https://antigravity.google/cli/install.ps1 | iex"';
    }
    return 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
  }

  updateCommand(): string {
    return 'agy update';
  }

  private resolveTierFromModel(model?: string): 'cheap' | 'standard' | 'premium' {
    const tiers = this.modelTiers();
    if (model === tiers.cheap) return 'cheap';
    if (model === tiers.premium) return 'premium';
    return 'standard';
  }

  private resolveDisplayModel(model?: string, tier?: 'cheap' | 'standard' | 'premium'): string {
    if (model && model !== 'cheap' && model !== 'standard' && model !== 'premium') {
      return model;
    }
    const resolvedTier: 'cheap' | 'standard' | 'premium' = (model as 'cheap' | 'standard' | 'premium') ?? tier ?? 'standard';
    return getModelOverride('agy', resolvedTier) ?? AGY_MODEL_FOR_TIER[resolvedTier];
  }

  buildPromptCommand(opts: PromptOptions): string {
    const { folder, promptFile, sessionId, resuming, unattended, inv, model, tier: inputTier, agentName, projectId } = opts;
    const escapedFolder = escapeDoubleQuoted(folder);
    const normalizedFolder = folder.replace(/\\/g, '/');
    const fullPromptPath = path.posix.join(normalizedFolder, promptFile);
    let instruction = taskInstruction(fullPromptPath, !!resuming);
    if (inv) {
      instruction = `[${inv}] ${instruction}`;
    }

    // Write per-workspace model override before launching agy.
    const displayModel = this.resolveDisplayModel(model, inputTier);

    // --add-dir is REQUIRED, not cosmetic: AGY does not adopt the process's
    // working directory as its workspace. A bare `cd <folder> && agy -p ...`
    // starts with NO active workspace, so the model cannot see the repo at all
    // and falls back to shelling out from ~/.gemini/antigravity-cli/scratch --
    // which then trips the headless permission wall on the first run_command.
    // (Live-verified on agy 1.2.8: the same prompt fails without --add-dir and
    // succeeds with it.) The `cd` is kept so relative paths a dispatched agent
    // builds itself still resolve.
    let cmd = `cd "${escapedFolder}" && ${AGY_DISPATCH_ENV}=1 agy ${this.workspaceDirFlag(escapedFolder)} ${this.projectFlag(projectId)} --model "${escapeDoubleQuoted(displayModel)}" --output-format json`;
    if (agentName) {
      cmd += ` --agent "${escapeDoubleQuoted(agentName)}"`;
    }
    cmd += ` -p "${instruction}"`;

    if (resuming) {
      if (sessionId) {
        cmd += ` --conversation "${escapeDoubleQuoted(sessionId)}"`;
      } else {
        cmd += ` --continue`;
      }
    }

    const permFlag = this.resolvePermissionFlag(unattended);
    if (permFlag) cmd += ` ${permFlag}`;

    // After agy exits, also print its transcript from disk. The JSON result
    // usually arrives on stdout (observed under gitbash on Windows too), but
    // agy can write to CONOUT$ instead, and the transcript is also where a
    // permission denial names its concrete target (detectAgyPermissionDenial).
    const transcriptScript = `${SCRIPTS_UNIX}/agy-transcript-reader.js`;
    const convArg = sessionId ? `"${escapeDoubleQuoted(sessionId)}"` : '""';
    const folderArg = `"${escapeDoubleQuoted(folder)}"`;
    cmd += `; node "${transcriptScript}" ${convArg} ${folderArg}`;

    return cmd;
  }

  skipPermissionsFlag(): string {
    return '--dangerously-skip-permissions';
  }

  /** `--project <id>` binds the run to the member's own agy project, whose
   *  permissionGrants compose_permissions writes. Without it agy runs under the
   *  machine-wide default-cli-project (docs/agy-provider.md
   *  section 1), so a missing id is a hard error, never an omitted flag. */
  projectFlag(projectId?: string): string {
    if (!projectId || !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(projectId)) {
      throw new Error('agy: refusing to dispatch without a valid agy project id (--project); run compose_permissions to provision one');
    }
    return `--project "${projectId}"`;
  }

  /** AGY's workspace is set by --add-dir, never inherited from the process cwd.
   *  See the comment in buildPromptCommand for why this is load-bearing. */
  workspaceDirFlag(escapedFolder: string): string {
    return `--add-dir "${escapedFolder}"`;
  }

  permissionModeAutoFlag(): string | null {
    return '--mode accept-edits';
  }

  workspaceEditPermissionFlag(): string | null {
    // Mirrors claude.ts's acceptEdits: auto-approves file-edit tools for the
    // dispatched agent's own work folder only, without the broad
    // --dangerously-skip-permissions bypass. This is AGY's baseline for any
    // headless dispatch -- without it, doers cannot edit/write a new file at
    // all, since a headless `-p` run cannot show a permission prompt.
    return '--mode accept-edits';
  }

  resolvePermissionFlag(unattended: false | 'auto' | 'dangerous' | undefined): string {
    if (unattended === 'dangerous') return this.skipPermissionsFlag();
    if (unattended === 'auto') {
      // AGY has no broader-but-still-classifier-safe mode beyond baseline
      // edit parity, so 'auto' does NOT escalate to a permission bypass here
      // (that would silently grant more than the operator asked for -- see
      // unattended='dangerous' for an explicit full-bypass opt-in).
      logWarn('agy', "WARNING: unattended='auto' has no broader-than-baseline mode for AGY -- using --mode accept-edits (same as default). Use unattended='dangerous' for a full permission bypass.");
    }
    // default (false/undefined) and 'auto' both resolve to the same baseline.
    return this.workspaceEditPermissionFlag() ?? '';
  }

  /** Parses the run's result and, when agy refused a tool call for lack of a
   *  grant, attaches the denial (see detectAgyPermissionDenial). A headless
   *  denial exits 0 with status SUCCESS and an empty response, so without this
   *  it is indistinguishable from a blank reply. */
  parseResponse(result: SSHExecResult, ctx?: ParseResponseContext): ParsedResponse {
    const parsed = this.parseResult(result);
    const denial = detectAgyPermissionDenial(result, ctx?.agentOs);
    if (denial) parsed.permissionDenial = denial;
    return parsed;
  }

  private parseResult(result: SSHExecResult): ParsedResponse {
    const raw = result.stdout;
    let extractedSessionId: string | undefined;
    const sessionMatch = raw.match(/FLEET_SESSION_ID:([^\r\n]+)/);
    if (sessionMatch) {
      extractedSessionId = sessionMatch[1].trim();
    }

    // Primary path: parse AGY's native JSON envelope from stdout
    // Format: {"conversation_id":"...","status":"SUCCESS"|"ERROR","response":"...","usage":{"input_tokens":...,"output_tokens":...}}
    try {
      const strippedForJson = stripAnsi(raw)
        .replace(/FLEET_TRANSCRIPT_START[\s\S]*?FLEET_TRANSCRIPT_END/g, '')
        .replace(/^FLEET_PID:\d+\r?\n/m, '')
        .replace(/^FLEET_SESSION_ID:[^\r\n]+\r?\n/m, '')
        .trim();

      const lines = strippedForJson.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      let parsedObj: any = null;
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (line.startsWith('{') && line.endsWith('}')) {
          try {
            const candidate = JSON.parse(line);
            const isEnvelopeStatus = candidate && (candidate.status === 'SUCCESS' || candidate.status === 'ERROR');
            const hasEnvelopeKeys = candidate && typeof candidate === 'object' && ('conversation_id' in candidate || isEnvelopeStatus) && ('response' in candidate || 'error' in candidate);
            if (hasEnvelopeKeys) {
              parsedObj = candidate;
              break;
            }
          } catch { /* keep looking */ }
        }
      }

      if (!parsedObj) {
        const firstBrace = strippedForJson.indexOf('{');
        const lastBrace = strippedForJson.lastIndexOf('}');
        if (firstBrace !== -1 && lastBrace > firstBrace) {
          try {
            const candidate = JSON.parse(strippedForJson.slice(firstBrace, lastBrace + 1));
            const isEnvelopeStatus = candidate && (candidate.status === 'SUCCESS' || candidate.status === 'ERROR');
            const hasEnvelopeKeys = candidate && typeof candidate === 'object' && ('conversation_id' in candidate || isEnvelopeStatus) && ('response' in candidate || 'error' in candidate);
            if (hasEnvelopeKeys) {
              parsedObj = candidate;
            }
          } catch { /* keep looking */ }
        }
      }

      if (!parsedObj) {
        const jsonMatch = strippedForJson.match(/\{[\s\S]*?"response"\s*:[\s\S]*?\}/);
        if (jsonMatch) {
          try {
            parsedObj = JSON.parse(jsonMatch[0]);
          } catch { /* fallthrough */ }
        }
      }

      if (parsedObj) {
        const convId = parsedObj.conversation_id && typeof parsedObj.conversation_id === 'string' && parsedObj.conversation_id.trim()
          ? parsedObj.conversation_id.trim()
          : undefined;

        const errString = typeof parsedObj.error === 'string' ? parsedObj.error.trim() : '';
        const resultText = (parsedObj.response && typeof parsedObj.response === 'string' && parsedObj.response.trim())
          ? parsedObj.response.trim()
          : errString;
        const isError = result.code !== 0 || parsedObj.status === 'ERROR';

        return {
          result: resultText,
          sessionId: convId ?? extractedSessionId,
          isError,
          raw,
          usage: parsedObj.usage && typeof parsedObj.usage === 'object' ? {
            input_tokens: parsedObj.usage.input_tokens ?? 0,
            output_tokens: parsedObj.usage.output_tokens ?? 0,
          } : undefined,
        };
      }
    } catch { /* fallthrough */ }

    // Secondary path: diagnostic warning on non-JSON fallthrough
    logWarn('agy_provider', 'No valid native JSON envelope found in AGY output; falling back to transcript/ANSI parsing');

    const startMarker = 'FLEET_TRANSCRIPT_START';
    const endMarker = 'FLEET_TRANSCRIPT_END';
    const startIdx = raw.indexOf(startMarker);
    const endIdx = raw.indexOf(endMarker);

    if (startIdx !== -1 && endIdx !== -1) {
      const section = raw.substring(startIdx + startMarker.length, endIdx);
      const lines = section.split('\n').map(l => l.trim()).filter(Boolean);
      let lastResponse = '';
      let sessionId: string | undefined;
      for (const line of lines) {
        try {
          const entry = JSON.parse(line) as { type?: string; source?: string; status?: string; content?: string; conversation_id?: string };
          if (sessionId === undefined && typeof entry.conversation_id === 'string' && entry.conversation_id.trim()) {
            sessionId = entry.conversation_id.trim();
          }
          const isModelTurn = (entry.source === 'MODEL' || entry.type === 'PLANNER_RESPONSE' || entry.type === 'MODEL_RESPONSE') && entry.type !== 'GENERIC' && entry.source !== 'SYSTEM';
          if (
            isModelTurn &&
            entry.status === 'DONE' &&
            typeof entry.content === 'string' &&
            entry.content.trim()
          ) {
            lastResponse = entry.content.trim();
          }
        } catch { /* skip malformed JSON lines */ }
      }
      if (lastResponse) {
        return {
          result: lastResponse,
          sessionId: sessionId ?? extractedSessionId,
          isError: result.code !== 0,
          raw,
          usage: undefined,
        };
      }
    }

    // Fallback: ANSI-strip stdout (covers cases where transcript is missing or incomplete)
    console.error('[agy] warning: transcript markers not found -- falling back to raw ANSI-stripped output');
    const stripped = agyOwnOutput(raw);
    return {
      result: stripped,
      sessionId: extractedSessionId,
      isError: result.code !== 0,
      raw,
      usage: undefined,
    };
  }

  // apra-fleet-hzeb.1: AGY has no distinct usage-limit event surface, so key off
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

  // apra-fleet-25yl.2.1: like Claude, an AGY dispatch is batch/CONOUT$-only --
  // the exec channel carries no mid-turn signal, so a `timeout_s`-sized
  // rolling deadline there is a false kill. AGY's working mechanism is the
  // StallDetector watching its brain/transcript directory (resolveSessionLogDir
  // below returns a real path), which still gets `timeout_s` as thresholdMs.
  execTimeoutSource(): ExecTimeoutSource {
    return 'total_ceiling';
  }

  resolveSessionLogPath(sessionId: string, _workFolder: string, homeDir?: string | null, targetOs?: TargetOS): string {
    const home = resolveHomeDir(homeDir);
    if (!home) return '';
    return joinForOS(targetOs, home, '.gemini', 'antigravity-cli', 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl');
  }

  resolveSessionLogDir(_workFolder: string, homeDir?: string | null, targetOs?: TargetOS): string | null {
    const home = resolveHomeDir(homeDir);
    if (!home) return null;
    return joinForOS(targetOs, home, '.gemini', 'antigravity-cli', 'brain');
  }

  resumeFlag(sessionId?: string, resuming?: boolean): string {
    if (!sessionId || !resuming) return '';
    // Only pass --conversation when resuming an existing session (agy uses it to
    // reload conversation history). For fresh sessions, agy ignores any UUID we
    // pass and creates its own -- transcript is found via folder lookup instead.
    return `--conversation "${escapeDoubleQuoted(sessionId)}"`;
  }

  modelTiers(): Record<'cheap' | 'standard' | 'premium', string> {
    return { ...AGY_MODEL_FOR_TIER };
  }

  modelForTier(tier: 'cheap' | 'standard' | 'premium'): string {
    return AGY_MODEL_FOR_TIER[tier];
  }

  modelFlag(model: string): string {
    return '';
  }

  listModelsArgs(): string {
    return 'models';
  }

  parseModelList(output: string): ModelCatalogEntry[] {
    return parseAgyModelList(output);
  }

  /** agy prints the rejection and exits before any model turn; the trailing
   *  transcript reader then exits 0, so the run parses as a plain-text
   *  "success" (or, from a JSON envelope, an ERROR whose text is the same
   *  rejection). A run that used tokens is a real reply, never a rejection. */
  detectInvalidModel(result: SSHExecResult, parsed: ParsedResponse): InvalidModelRejection | null {
    const used = (parsed.usage?.input_tokens ?? 0) + (parsed.usage?.output_tokens ?? 0);
    if (used > 0) return null;
    // parsed.result can be a transcript turn rather than what agy printed: a
    // resumed run whose stdout has no JSON envelope parses to the PREVIOUS
    // turn from the transcript. So agy's own stdout is checked too.
    return detectAgyInvalidModelText(parsed.result ?? '')
      ?? detectAgyInvalidModelText(agyOwnOutput(result.stdout ?? ''))
      ?? detectAgyInvalidModelText(result.stderr ?? '');
  }

  agentDirectories(agentName: string): { project: string; home: string } {
    const rel = `.gemini/antigravity-cli/agents/${agentName}.md`;
    return { project: rel, home: rel };
  }

  transformAgent(content: string, relPath: string): string {
    return transformAgentForAgy(content, relPath);
  }

  agentNameFlag(agentName: string): string {
    return `--agent "${escapeDoubleQuoted(agentName)}"`;
  }

  classifyError(output: string): PromptErrorCategory {
    return classifyPromptError(output);
  }

  /** The member's own agy project file, named by the id `agy --new-project`
   *  created for it (Agent.agyProjectId). ensureAgyProject must have run first;
   *  a member without an id has no file fleet may write. */
  permissionConfigPaths(agent?: Agent): string[] {
    const id = agent?.agyProjectId;
    if (!id) {
      throw new Error('agy: member has no agy project id -- provision it (ensureAgyProject) before composing permissions');
    }
    return [`~/.gemini/config/projects/${id}.json`];
  }

  /** Only `permissionGrants.permissionGrants.{allow,deny}` -- deliverConfigFile
   *  deep-merges this into the file agy created, so the id, name and
   *  projectResources agy wrote are kept as they are. */
  composePermissionConfig(
    _role: 'doer' | 'reviewer',
    allow: string[] = [],
    agent?: Agent,
    opts: ComposePermissionOptions = {},
  ): Array<Record<string, unknown> | string> {
    this.permissionConfigPaths(agent);
    const agyAllow = formatAgyPermissionRules(convertClaudeAllowToAgyPermissions(allow, {
      os: agent?.os,
      homeDir: opts.memberHomeDir,
      warnings: opts.warnings,
    }));
    return [{
      permissionGrants: {
        permissionGrants: {
          allow: agyAllow,
          // Fleet tools outside the member allowlist, plus process-killing
          // commands (which reduce, but cannot rule out, a role killing
          // processes it did not start).
          deny: [...AGY_ORCHESTRATOR_DENY_RULES, ...agyProcessKillDenyRules(agyCommandRules)],
        },
      },
    }];
  }

  /** agy configures MCP servers in machine-global ~/.gemini/config/mcp_config.json.
   *  Writes the member's MCP URL (with ?member=<uuid>) so the member connects to the
   *  fleet MCP server with member scope and proper KB/code identity. */
  async syncMemberMcpEntry(ctx: MemberMcpSyncContext): Promise<MemberMcpSyncResult> {
    if (!ctx.memberHomeDir) {
      throw new Error('agy: the member home directory could not be resolved, so mcp_config.json cannot be checked');
    }
    const isWindows = ctx.agentOs === 'windows';
    const posix = isPosixShell(isWindows, ctx.shell);
    const file = joinMemberPath(ctx.memberHomeDir.trim(), '.gemini/config/mcp_config.json', isWindows, ctx.shell);
    const pruned = await pruneLegacyMcpInMemberFile(ctx.execCommand, file, posix);

    let detail: string;
    if (ctx.url !== null) {
      let config: Record<string, unknown>;
      try {
        config = await readMemberJson(ctx.execCommand, file, posix);
      } catch (e) {
        if (e instanceof MemberConfigNotJsonError) {
          throw new MemberConfigNotJsonError(file, 'is not strict JSON', 'agy-config-unparseable');
        }
        throw e;
      }
      const mcpServers = (config.mcpServers && typeof config.mcpServers === 'object' && !Array.isArray(config.mcpServers))
        ? config.mcpServers as Record<string, unknown>
        : {};
      const cur = mcpServers[MEMBER_MCP_SERVER_NAME] as Record<string, unknown> | undefined;
      if (cur && typeof cur.url === 'string' && !cur.url.includes('member=')) {
        detail = `agy: preserved user-configured ${MEMBER_MCP_SERVER_NAME} in ${file}`;
      } else {
        const wanted: Record<string, unknown> = {
          url: ctx.url,
          ...(ctx.headers && Object.keys(ctx.headers).length > 0 ? { headers: ctx.headers } : {}),
        };
        const current = !!cur && typeof cur === 'object' && JSON.stringify(cur) === JSON.stringify(wanted);
        if (current && !pruned) {
          detail = `agy: ${file} already up to date`;
        } else {
          mcpServers[MEMBER_MCP_SERVER_NAME] = wanted;
          config.mcpServers = mcpServers;
          if (ctx.headers && Object.keys(ctx.headers).length > 0) {
            await writeSecretBearingConfig(ctx, file, JSON.stringify(config, null, 2) + '\n', posix);
          } else {
            await writeMemberJson(ctx.execCommand, file, config, posix);
          }
          detail = `agy: wrote ${MEMBER_MCP_SERVER_NAME} in ${file}`;
        }
      }
    } else if (ctx.removeOnlyOwnEntry) {
      let config: Record<string, unknown>;
      try {
        config = await readMemberJson(ctx.execCommand, file, posix);
      } catch {
        config = {};
      }
      const mcpServers = (config.mcpServers && typeof config.mcpServers === 'object' && !Array.isArray(config.mcpServers))
        ? config.mcpServers as Record<string, unknown>
        : {};
      const cur = mcpServers[MEMBER_MCP_SERVER_NAME] as Record<string, unknown> | undefined;
      if (cur && typeof cur.url === 'string' && cur.url.includes(`member=${encodeURIComponent(ctx.agent.id)}`)) {
        delete mcpServers[MEMBER_MCP_SERVER_NAME];
        if (Object.keys(mcpServers).length === 0) {
          delete config.mcpServers;
        } else {
          config.mcpServers = mcpServers;
        }
        await writeMemberJson(ctx.execCommand, file, config, posix);
        detail = `agy: removed ${MEMBER_MCP_SERVER_NAME} from ${file}`;
      } else {
        detail = pruned ? `agy: pruned apra-fleet-member from ${file}` : 'agy: no member MCP entry to remove';
      }
    } else {
      detail = pruned ? `agy: pruned apra-fleet-member from ${file}` : 'agy: no per-project MCP config; nothing to write';
    }

    return {
      workFolderFiles: [],
      detail,
    };
  }

  async preparePermissionsDelivery(
    _agent: Agent,
    execCommand: WorkspaceTrustExecFn,
    memberHomeDir?: string | null,
    agentOs: 'linux' | 'macos' | 'windows' = 'linux',
    shell?: MemberShell,
  ): Promise<string[]> {
    const warnings: string[] = [];
    const skillsResult = await checkAgyMemberSkills(execCommand, memberHomeDir, agentOs, shell);
    if (skillsResult?.warning) {
      logWarn('agy', skillsResult.warning);
      warnings.push(skillsResult.warning);
    }
    return warnings;
  }

  supportsOAuthCopy(): boolean {
    return false;
  }

  supportsApiKey(): boolean {
    return true;
  }

  oauthCredentialFiles(): Array<{ localPath: string; remotePath: string }> | null {
    return [
      { localPath: '~/.gemini/oauth_creds.json', remotePath: '~/.gemini/oauth_creds.json' },
      { localPath: '~/.gemini/google_accounts.json', remotePath: '~/.gemini/google_accounts.json' },
    ];
  }

  oauthSettingsMerge(): Record<string, unknown> | null {
    return null;
  }

  oauthEnvVarsToUnset(): string[] {
    return ['ANTIGRAVITY_API_KEY'];
  }

  authEnvVarForToken(token: string): string {
    return 'ANTIGRAVITY_API_KEY';
  }

  wrapWindowsPrompt(setupCmd: string, filePath: string, argList: string, sessionId?: string, model?: string, tier?: 'cheap' | 'standard' | 'premium'): string {
    // Write per-workspace model override before launching agy (mirrors buildPromptCommand).
    const displayModel = this.resolveDisplayModel(model, tier);

    let cmd = `${setupCmd}$env:${AGY_DISPATCH_ENV} = '1'; Write-Output "FLEET_PID:$pid"; ${filePath} --model "${escapeDoubleQuoted(displayModel)}" ${argList}`;

    // After agy exits, read its conversation transcript via the installed helper script.
    // Since wrapWindowsPrompt doesn't receive folder directly, pass empty string for argv[2]
    // so the script falls back gracefully (UUID lookup still works when agy honors --conversation).
    const transcriptScript = `${SCRIPTS_WIN}\\agy-transcript-reader.js`;
    const convArg = sessionId ? `"${escapeDoubleQuoted(sessionId)}"` : '""';
    cmd += `; node "${transcriptScript}" ${convArg} ""`;

    return cmd;
  }

  jsonOutputFlag(): string {
    return '--output-format json';
  }

  headlessInvocation(promptLiteral: string): string {
    return `-p "${promptLiteral}"`;
  }

  async ensureWorkspaceTrusted(
    _workFolder: string,
    _execCommand: WorkspaceTrustExecFn,
    _agentOs?: 'linux' | 'macos' | 'windows',
    _shell?: MemberShell,
  ): Promise<EnsureWorkspaceTrustedResult> {
    // Live-verified (docs/agy-provider.md section 5): a
    // headless run with --project enforces the project's grants in a folder
    // fleet never seeded into trustedWorkspaces, so there is nothing to seed.
    return { seeded: false, detail: 'agy: no workspace trust needed -- grants bind via --project' };
  }
}

// --- Permission denials -----------------------------------------------------
//
// A headless agy run that needs a grant it does not have exits 0 and reports
// the refusal in three places (docs/agy-provider.md section 4):
//   1. the --output-format json result: "denied_actions":[{"action":"command",...}]
//      (with "status":"SUCCESS" and usually "response":"");
//   2. stderr: a tool required the "command" permission that headless mode
//      cannot prompt for, so it was auto-denied ...;
//   3. the transcript (printed between FLEET_TRANSCRIPT_START/END by
//      agy-transcript-reader.js): an ERROR step
//      permission check failed for command "git status --short --branch": user denied ...
//      (Linux/macOS name a shell command "unsandboxed" there: permission check
//      failed for unsandboxed "whoami": user denied ...).

const AGY_STDERR_DENIAL_RE = /a tool required the "([a-z_]+)" permission that headless mode cannot prompt for/g;
const AGY_TRANSCRIPT_DENIAL_RES = [
  /permission check failed for ([a-z_]+) "([\s\S]*?)": user denied/,
  /user denied permission for ([a-z_]+)\(([^)]*)\)/,
];
const SHELL_CHAIN_RE = /[|;`]|&&|\$\(/;

/** What agy itself printed on stdout: the wrapper's FLEET_PID line, the
 *  transcript reader's FLEET_SESSION_ID line and transcript block removed,
 *  ANSI codes and carriage returns stripped. */
function agyOwnOutput(raw: string): string {
  return stripAnsi(raw)
    .replace(/FLEET_TRANSCRIPT_START[\s\S]*?FLEET_TRANSCRIPT_END/g, '')
    .replace(/^FLEET_PID:\d+\r?\n/m, '')
    .replace(/^FLEET_SESSION_ID:[^\r\n]+\r?\n/m, '')
    .replace(/\r/g, '')
    .trim();
}

function stripTranscript(text: string): string {
  return text.replace(/FLEET_TRANSCRIPT_START[\s\S]*?FLEET_TRANSCRIPT_END/g, '');
}

const SHELL_SEQUENCE_RE = /[|;`]|&&/;
const PLAIN_COMMAND_WORD_RE = /^[\w.+-]+$/;

/** The compose_permissions grants that allow one denied call, delegated to shared suggestedGrantsForDenial. */
function suggestedGrantsFor(item: PermissionDenialItem): string[] {
  return suggestedGrantsForDenial(item);
}

function cleanArg(val: unknown): string | undefined {
  if (typeof val !== 'string' || !val.trim()) return undefined;
  let clean = val.trim();
  if (clean.startsWith('"') && clean.endsWith('"') && clean.length >= 2) {
    try { clean = JSON.parse(clean); } catch { clean = clean.slice(1, -1); }
  }
  clean = clean.replace(/^"+|"+$/g, '').trim();
  return clean || undefined;
}

interface ToolCallExtractor {
  action: string;
  reportedMatches: readonly string[];
  matches: (toolName: string) => boolean;
  extractTarget: (args: Record<string, unknown>, toolName: string) => string | undefined;
}

/** Declarative registry mapping AGY tool calls to denied actions and concrete targets. */
const TOOL_CALL_EXTRACTORS: readonly ToolCallExtractor[] = [
  {
    action: 'command',
    reportedMatches: ['command', 'unsandboxed'],
    matches: (name) => name === 'run_command' || name === 'execute_command' || name === 'bash',
    extractTarget: (args) => cleanArg(args.CommandLine || args.command || args.cmd),
  },
  {
    action: 'write_file',
    reportedMatches: ['write_file', 'filesystem'],
    matches: (name) => name === 'write_to_file' || name === 'replace_file_content' || name === 'edit_file',
    extractTarget: (args) => cleanArg(args.TargetFile || args.path || args.file_path),
  },
  {
    action: 'read_file',
    reportedMatches: ['read_file', 'filesystem'],
    matches: (name) => name === 'view_file' || name === 'read_file',
    extractTarget: (args) => cleanArg(args.AbsolutePath || args.path || args.file_path),
  },
  {
    action: 'mcp',
    reportedMatches: ['mcp'],
    matches: (name) => name === 'call_mcp_tool' || name.startsWith('mcp_') || name.startsWith('mcp__'),
    extractTarget: (args, name) => {
      if (name === 'call_mcp_tool') {
        const s = cleanArg(args.ServerName || args.server_name);
        const t = cleanArg(args.ToolName || args.tool_name);
        return s && t ? `${s}/${t}` : undefined;
      }
      const clean = name.replace(/^mcp_+/, '');
      const sep = clean.indexOf('__');
      if (sep > 0) return `${clean.slice(0, sep)}/${clean.slice(sep + 2)}`;
      const singleSep = clean.indexOf('_');
      if (singleSep > 0) return `${clean.slice(0, singleSep)}/${clean.slice(singleSep + 1)}`;
      return clean;
    },
  },
  {
    action: 'read_url',
    reportedMatches: ['read_url', 'execute_url'],
    matches: (name) => name === 'read_url_content' || name === 'read_browser_page' || name === 'search_web',
    extractTarget: (args) => cleanArg(args.Url || args.url || args.query),
  },
];

/**
 * Detects an agy permission denial in a dispatch's output. The JSON result is
 * authoritative when present: a non-empty denied_actions is a denial whatever
 * its status, and a result without it is not (older transcript steps are
 * ignored). Without a JSON result, the stderr auto-denied line or a
 * transcript ERROR step from the current turn counts. Targets always come
 * from the current turn's transcript steps.
 */
export function detectAgyPermissionDenial(result: SSHExecResult, agentOs?: ParseResponseContext['agentOs']): PermissionDenial | undefined {
  const stdout = stripAnsi(result.stdout ?? '');
  const outside = stripTranscript(stdout);
  const signals: PermissionDenial['signals'] = [];

  // 1. JSON result envelope(s) outside the transcript section.
  let sawEnvelope = false;
  const jsonActions: string[] = [];
  for (const line of outside.split(/\r?\n/)) {
    const l = line.trim();
    const start = l.indexOf('{');
    if (start < 0 || !l.endsWith('}')) continue;
    let obj: any;
    try { obj = JSON.parse(l.slice(start)); } catch { continue; }
    if (!obj || typeof obj !== 'object') continue;
    if ('conversation_id' in obj || 'denied_actions' in obj || obj.status === 'SUCCESS' || obj.status === 'ERROR') sawEnvelope = true;
    if (Array.isArray(obj.denied_actions)) {
      for (const d of obj.denied_actions) {
        const action = typeof d === 'string' ? d : (d && typeof d.action === 'string' ? d.action : undefined);
        if (action) jsonActions.push(action);
      }
    }
  }
  if (jsonActions.length) signals.push('result_json');

  // 2. stderr (and, defensively, stdout outside the transcript).
  const stderrActions: string[] = [];
  for (const text of [result.stderr ?? '', outside]) {
    for (const m of text.matchAll(AGY_STDERR_DENIAL_RE)) stderrActions.push(m[1]);
  }
  if (stderrActions.length) signals.push('stderr');

  // 3. Transcript ERROR steps of the current turn (after the last user input).
  const transcriptItems: PermissionDenialItem[] = [];
  const section = /FLEET_TRANSCRIPT_START([\s\S]*?)FLEET_TRANSCRIPT_END/.exec(stdout)?.[1];
  if (section) {
    const entries: any[] = [];
    for (const line of section.split(/\r?\n/)) {
      const l = line.trim();
      if (!l.startsWith('{')) continue;
      try { entries.push(JSON.parse(l)); } catch { /* skip */ }
    }
    let from = 0;
    entries.forEach((e, i) => { if (e && e.type === 'USER_INPUT') from = i + 1; });
    for (const e of entries.slice(from)) {
      if (!e || e.status !== 'ERROR' || typeof e.error !== 'string') continue;
      for (const re of AGY_TRANSCRIPT_DENIAL_RES) {
        const m = re.exec(e.error);
        if (m) {
          transcriptItems.push({ action: m[1], target: m[2] });
          break;
        }
      }
    }
    if (transcriptItems.length === 0 && (jsonActions.length > 0 || stderrActions.length > 0)) {
      // When AGY auto-denies a tool in headless mode, it terminates immediately
      // without writing an ERROR step. Extract the denied action's target from the
      // last model turn's pending tool call in this turn that matches the reported denied actions.
      const reported = new Set([...jsonActions, ...stderrActions]);
      for (let i = entries.length - 1; i >= from; i--) {
        const e = entries[i];
        if (e && Array.isArray(e.tool_calls) && e.tool_calls.length > 0) {
          for (const call of e.tool_calls) {
            const name = call.name;
            const args = (call.args || {}) as Record<string, unknown>;
            for (const extractor of TOOL_CALL_EXTRACTORS) {
              if (extractor.matches(name) && extractor.reportedMatches.some(r => reported.has(r))) {
                const target = extractor.extractTarget(args, name);
                if (target) {
                  transcriptItems.push({ action: extractor.action, target });
                  break;
                }
              }
            }
          }
          if (transcriptItems.length > 0) break;
        }
      }
    }
  }
  if (transcriptItems.length) signals.push('transcript');

  const denied = jsonActions.length > 0 || stderrActions.length > 0 || (!sawEnvelope && transcriptItems.length > 0);
  if (!denied) return undefined;

  const denials: PermissionDenialItem[] = [];
  const seen = new Set<string>();
  const add = (item: PermissionDenialItem) => {
    const key = `${item.action}\u0000${item.target ?? ''}`;
    if (!seen.has(key)) { seen.add(key); denials.push(item); }
  };
  transcriptItems.forEach(add);
  for (const action of [...jsonActions, ...stderrActions]) {
    if (!denials.some(d => d.action === action)) add({ action });
  }
  const actions = [...new Set(denials.map(d => d.action))];
  const perDenial = denials.map(d => suggestedGrantsForDenial(d));
  denials.forEach((d, i) => { d.suggestedGrants = perDenial[i]; });
  const primary = [...new Set(perDenial.map(g => g[0]).filter((g): g is string => !!g))];
  const narrow = [...new Set(perDenial.flatMap(g => g.slice(1)))].filter(g => !primary.includes(g));
  const suggestedGrants = [...primary, ...narrow];

  const what = denials.map(d => (d.target ? `${d.action} "${d.target}"` : d.action)).join(', ');
  let hint = `agy auto-denied ${what} (headless mode cannot prompt for permission).`;
  if (suggestedGrants.length) {
    hint += ` Grant it with compose_permissions grant: ${JSON.stringify(primary)} and retry.`;
    if (narrow.length) hint += ` Narrower alternative (this exact command line only): ${JSON.stringify(narrow)}.`;
  } else {
    hint += ' No compose_permissions grant maps to this action automatically; grant it on the member by hand or escalate.';
  }
  if (actions.includes('command') || actions.includes('unsandboxed')) {
    hint += agentOs === 'windows'
      ? ' On Windows, Bash(<bin>:*) composes to command(<bin>) plus command(regex:<bin> .*), which allows <bin> with any arguments.'
      : ' Bash(<bin>:*) composes to command(<bin>) plus command(regex:<bin> .*): command(<bin>) matches <bin> and its arguments by word prefix, and a command line with $(...), backticks, brace expansion or redirections needs the regex rule, which matches the full line.';
  }

  // A refusal of a fleet tool outside the member allowlist hit one of the deny
  // rules compose writes on purpose (agyMemberDenyRules): member tool policy,
  // never a missing grant. One such call makes the whole denial non-healable
  // with no suggested grants, exactly like the Claude provider, so a complete
  // reply is a warning and the heal stops not_healable instead of granting.
  const policyRules = new Set(agyMemberDenyRules());
  const policyCalls = denials.filter(d => d.action === 'mcp' && !!d.target && policyRules.has(`mcp(${d.target.trim()})`));
  if (policyCalls.length > 0) {
    for (const d of denials) d.suggestedGrants = [];
    const tools = [...new Set(policyCalls.map(d => d.target!.trim()))].join(', ');
    const policyHint = `agy refused ${what}: ${tools} ${policyCalls.length === 1 ? 'is a fleet tool' : 'are fleet tools'} outside the member tool allowlist, denied by the member's own permission config on purpose. A member session may only use the knowledge-bank and code-intelligence tools; no grant is ever added for this. Do the work without ${policyCalls.length === 1 ? 'that tool' : 'those tools'}.`;
    return { actions, denials, suggestedGrants: [], hint: policyHint, signals, healable: false, cause: 'policy_deny' };
  }
  return { actions, denials, suggestedGrants, hint, signals };
}

// Derived from the shared member allowlist (src/services/member-tool-allowlist.ts)
// rather than hand-listed: agy members get exactly the base member allowlist,
// and the agy orchestrator denies every other registered tool. agy members are
// not channel-capable, so MEMBER_CHANNEL_TOOLS (respond_to_message) stays denied.
export const AGY_MEMBER_ALLOWED_TOOLS: string[] = [...MEMBER_ALLOWED_TOOLS];

export const AGY_ORCHESTRATOR_DENIED_TOOLS: string[] = [...MEMBER_DENIED_TOOLS];

// Exactly the complement of the member allowlist on the apra-fleet server. The
// retired apra-fleet-member alias is no longer denied here: compose prunes that
// entry from agy's mcp_config.json instead (syncMemberMcpEntry).
export const AGY_ORCHESTRATOR_DENY_RULES: string[] = agyMemberDenyRules();

export interface AgySkillsCheckResult {
  installed: string[];
  skillsDir?: string;
  probeFailed: boolean;
  warning?: string;
}

export async function checkAgyMemberSkills(
  execCommand: WorkspaceTrustExecFn,
  memberHomeDir?: string | null,
  agentOs: 'linux' | 'macos' | 'windows' = 'linux',
  shell?: MemberShell,
): Promise<AgySkillsCheckResult> {
  const jsCode = `const fs = require('fs');
const path = require('path');
const home = ${memberHomeDir ? JSON.stringify(memberHomeDir) : 'process.env.HOME || process.env.USERPROFILE'};
const skillsDir = path.join(home, '.gemini', 'antigravity-cli', 'skills');
const pmInstalled = fs.existsSync(path.join(skillsDir, 'pm'));
const fleetInstalled = fs.existsSync(path.join(skillsDir, 'fleet'));
console.log(JSON.stringify({ pmInstalled, fleetInstalled, skillsDir }));
`;
  const cmd = buildAgyNodeCommand(jsCode, agentOs, 'FLEET_SKILLS_EOF');

  let result: SSHExecResult;
  try {
    result = await execCommand(cmd, 5000);
  } catch (err: any) {
    const detail = err?.message || String(err);
    return {
      installed: [],
      probeFailed: true,
      warning: `[fleet:warn] agy: member skills check probe could not run (${detail}). Global skill isolation status unverified.`,
    };
  }

  if (result.code !== 0) {
    const errOutput = (result.stderr || result.stdout || '').trim();
    const detail = errOutput ? `exit code ${result.code}: ${errOutput}` : `exit code ${result.code}`;
    return {
      installed: [],
      probeFailed: true,
      warning: `[fleet:warn] agy: member skills check probe could not run (${detail}). Global skill isolation status unverified.`,
    };
  }

  const raw = result.stdout ? result.stdout.trim() : '';
  if (!raw) {
    return {
      installed: [],
      probeFailed: true,
      warning: `[fleet:warn] agy: member skills check probe could not run (empty output). Global skill isolation status unverified.`,
    };
  }

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return {
        installed: [],
        probeFailed: true,
        warning: `[fleet:warn] agy: member skills check probe could not run (non-object JSON output). Global skill isolation status unverified.`,
      };
    }
    const installed: string[] = [];
    if (parsed.pmInstalled) installed.push('pm');
    if (parsed.fleetInstalled) installed.push('fleet');
    const skillsDir = typeof parsed.skillsDir === 'string' ? parsed.skillsDir : undefined;
    if (installed.length > 0) {
      const list = installed.join(', ');
      const loc = skillsDir ? ` in ${skillsDir}` : '';
      return {
        installed,
        skillsDir,
        probeFailed: false,
        warning: `[fleet:warn] agy: AGY provider has no per-member skill isolation mechanism. Global skill(s) [${list}] are installed${loc} and will be visible to this member.`,
      };
    }
    return {
      installed: [],
      skillsDir,
      probeFailed: false,
    };
  } catch (e: any) {
    return {
      installed: [],
      probeFailed: true,
      warning: `[fleet:warn] agy: member skills check probe could not run (unparseable output: ${raw}). Global skill isolation status unverified.`,
    };
  }
}

export function checkAgyGlobalSkillsWarning(homeDir?: string | null): string | null {
  const home = resolveHomeDir(homeDir);
  if (!home) return null;
  const skillsDir = path.join(home, '.gemini', 'antigravity-cli', 'skills');
  const pmInstalled = fs.existsSync(path.join(skillsDir, 'pm'));
  const fleetInstalled = fs.existsSync(path.join(skillsDir, 'fleet'));
  if (pmInstalled || fleetInstalled) {
    const list = [pmInstalled && 'pm', fleetInstalled && 'fleet'].filter(Boolean).join(', ');
    return `[fleet:warn] agy: AGY provider has no per-member skill isolation mechanism. Global skill(s) [${list}] are installed in ${skillsDir} and will be visible to AGY members.`;
  }
  return null;
}

export interface AgyPermissionRule {
  action: 'command' | 'read_file' | 'write_file' | 'mcp' | 'read_url' | 'execute_url' | 'custom' | 'invoke_subagent' | 'send_message';
  target: string;
}

/** The ONLY actions AGY accepts in `permissions.allow`. Taken verbatim from the
 *  CLI's own validation regex (agy 1.2.8):
 *    ^(command|read_file|write_file|read_url|mcp|execute_url|unsandboxed)\s*\(.*\)$
 *  `custom`, `invoke_subagent` and `send_message` are NOT permission actions --
 *  the latter two are AGY *tool* names with no permission gate of their own --
 *  so rules carrying them are dropped at serialization time rather than written
 *  as entries AGY would reject. */
const AGY_PERMISSION_ACTIONS = new Set(['command', 'read_file', 'write_file', 'read_url', 'mcp', 'execute_url', 'unsandboxed']);

/**
 * Render structured rules into the ONLY shape AGY's permission parser
 * accepts: a flat array of `action(target)` STRINGS in permissionGrants.allow.
 *
 * Before this, fleet wrote the `{ action, target }` objects straight through.
 * AGY silently ignored every one of them, so a headless `-p` dispatch behaved
 * as if the member had no grants at all and died on the first tool call with
 * "a tool required the \"command\" permission that headless mode cannot prompt
 * for, so it was auto-denied" -- the failure this function exists to prevent.
 *
 * Rules whose action is outside AGY's vocabulary are dropped with a warning:
 * writing entries its parser rejects causes validation failure.
 * The dropped tokens are already surfaced by
 * convertClaudeAllowToAgyPermissions' own warnings for manual escalation.
 */
export function formatAgyPermissionRules(rules: AgyPermissionRule[]): string[] {
  const out: string[] = [];
  for (const rule of rules) {
    if (!AGY_PERMISSION_ACTIONS.has(rule.action)) {
      console.warn(`[agy] dropping permission rule "${rule.action}(${rule.target})": AGY's permissions.allow accepts only ${[...AGY_PERMISSION_ACTIONS].join(', ')}.`);
      continue;
    }
    const entry = `${rule.action}(${rule.target})`;
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

const PATH_SCOPED_READ_RE = /^(?:Read|Glob|Grep)\((.+)\)$/;
const PATH_SCOPED_WRITE_RE = /^(?:Write|Edit)\((.+)\)$/;

/** Options for convertClaudeAllowToAgyPermissions. All optional: without them
 *  a `~` path cannot be resolved. */
export interface AgyConvertOptions {
  /** The member's OS. Command rules are the same on every OS (see
   *  agyCommandRules); kept for callers and future OS-specific mappings. */
  os?: 'linux' | 'macos' | 'windows';
  /** The member's home directory, resolved in JavaScript by the caller
   *  (getMemberHomeDir), used to expand a leading `~` in path grants. */
  homeDir?: string | null;
  /** Receives one line per grant that could not be expressed and was dropped. */
  warnings?: string[];
}

/** Escapes regex metacharacters so a literal command prefix can sit inside an
 *  agy `regex:` target. Spaces are kept. */
export function escapeAgyRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The agy `command` targets for one Claude command prefix, on every OS. agy
 *  prefix-matches `command(git)` word by word only for a command line it can
 *  split into words: on Windows that excludes most lines (PowerShell/cmd), and
 *  on Linux/macOS a line with command substitution, backticks, brace expansion
 *  or fd redirections disables prefix matching. A `regex:` target is matched
 *  against the full raw line (docs/agy-provider.md section 3),
 *  so a prefix grant becomes the bare command plus a regex for any arguments.
 *  A command deny rule must be built here too, so it matches full lines. */
export function agyCommandRules(cmd: string): string[] {
  if (cmd === '*') return ['*'];
  return [cmd, `regex:${escapeAgyRegex(cmd)} .*`];
}

/** Reduces a Claude path pattern to the plain path agy's read_file/write_file
 *  targets take (agy has no globs and grants a directory recursively): a
 *  leading `~` becomes the member's home directory, a trailing `/**` or `/*`
 *  becomes the directory itself, and a bare `*`/`**` is the global wildcard.
 *  A glob anywhere else cannot be expressed: no target is returned and the
 *  caller drops the grant with a warning. */
function agyPathTarget(item: string, opts: AgyConvertOptions): { target?: string; reason?: string } {
  let inner = item.slice(item.indexOf('(') + 1, -1).trim();
  if (inner === '*' || inner === '**') return { target: '*' };
  if (inner === '~' || inner.startsWith('~/') || inner.startsWith('~\\')) {
    if (!opts.homeDir) return { reason: 'the member home directory is unknown, so ~ cannot be resolved' };
    const home = opts.homeDir.replace(/\\/g, '/').replace(/\/+$/, '');
    inner = inner === '~' ? home : `${home}/${inner.slice(2).replace(/\\/g, '/')}`;
  }
  const stripped = inner.replace(/[\\/]\*{1,2}$/, '');
  if (/[*?]/.test(stripped)) return { reason: 'agy path targets cannot hold a glob' };
  const trimmed = stripped.replace(/[\\/]+$/, '');
  return { target: trimmed || '*' };
}

export function convertClaudeAllowToAgyPermissions(allow: string[], opts: AgyConvertOptions = {}): AgyPermissionRule[] {
  const rules: AgyPermissionRule[] = [];
  const added = new Set<string>();

  const addRule = (action: AgyPermissionRule['action'], target: string) => {
    const key = `${action}:${target}`;
    if (!added.has(key)) {
      added.add(key);
      rules.push({ action, target });
    }
  };
  const addPathRule = (action: 'read_file' | 'write_file', item: string) => {
    const { target, reason } = agyPathTarget(item, opts);
    if (target !== undefined) {
      addRule(action, target);
      return;
    }
    const line = `agy: dropped "${item}" -- ${reason}; grant a directory or an exact path instead.`;
    console.warn(`[fleet:warn] ${line}`);
    if (opts.warnings && !opts.warnings.includes(line)) opts.warnings.push(line);
  };
  const addDropWarning = (item: string, reason: string) => {
    const line = `agy: dropped "${item}" -- ${reason}`;
    console.warn(`[fleet:warn] ${line}`);
    if (opts.warnings && !opts.warnings.includes(line)) opts.warnings.push(line);
  };

  for (const item of allow) {
    if (item === 'Read' || item === 'Glob' || item === 'Grep') {
      addRule('read_file', '*');
    } else if (item === 'Write' || item === 'Edit') {
      addRule('write_file', '*');
    } else if (PATH_SCOPED_READ_RE.test(item)) {
      // Path-scoped Claude grant, e.g. Read(/home/u/.claude/skills/**). AGY
      // targets are path PREFIXES (`read_file(/Users/alice/notes)`), so the
      // trailing glob is stripped; a bare `Read`/`Write` (no argument) is
      // unrestricted in Claude and keeps mapping to '*' above.
      addPathRule('read_file', item);
    } else if (PATH_SCOPED_WRITE_RE.test(item)) {
      addPathRule('write_file', item);
    } else if (item === 'Agent' || item.startsWith('Agent(')) {
      addRule('invoke_subagent', '*');
      addRule('send_message', '*');
      addDropWarning(item, 'AGY permissions.allow has no subagent action; subagents are not gated by permissions.allow.');
    } else if (item.startsWith('Bash(')) {
      const inner = item.endsWith(')') ? item.slice(5, -1).trim() : '';
      if (inner && !inner.includes('*')) {
        // Exact grant (no wildcard): that command line only, no widening.
        addRule('command', inner);
      } else {
        const match = item.match(/^Bash\(([^:*]+)(?::|\s|\*|\))/);
        if (match && match[1]) {
          for (const t of agyCommandRules(match[1].trim())) addRule('command', t);
        } else {
          addRule('command', '*');
        }
      }
    } else if (item === 'Bash') {
      addRule('command', '*');
    } else if (item.startsWith('Mcp(')) {
      const match = item.match(/^Mcp\(([^)]+)\)/);
      addRule('mcp', match ? match[1] : '*');
    } else if (item === 'Mcp') {
      addRule('mcp', '*');
    } else if (item.startsWith('mcp__')) {
      // Claude's real MCP permission-string format is `mcp__<server>__<tool>`
      // (e.g. "mcp__apra-fleet__kb_capture") -- NOT the fictional `Mcp(name)`
      // shape above. AGY expresses the SAME per-tool granularity as
      // `mcp(<server>/<tool>)` (its own docs: "mcp(<server_name>/<tool_name>)
      // e.g. mcp(buganizer/get_bugs)", and a denial reads
      // `user denied permission for mcp(apra-fleet/kb_session_prime)`), so the
      // two map across exactly, with no widening.
      //
      // This previously refused to map at all, on the belief that AGY was
      // server-granular only -- which WOULD have been a privilege escalation,
      // since the 'apra-fleet' server colocates safe read-only KB tools with
      // destructive fleet-admin ones (remove_member, shutdown_server,
      // credential_store_*; see src/services/tool-registry.ts). That belief is
      // wrong for AGY 1.2.8, and the cost of the workaround was real: the
      // deployer's Step 0 kb_session_prime was auto-denied in headless mode,
      // taking the whole Deploy phase down with it. Note what is NOT done here:
      // a bare server-level `mcp(apra-fleet)` is still never emitted.
      const rest = item.slice('mcp__'.length);
      const sep = rest.indexOf('__');
      if (sep < 0) {
        addDropWarning(item, 'unmapped mcp permission token (expected mcp__<server>__<tool>); grant a supported AGY permission instead.');
        addRule('custom', item);
      } else {
        addRule('mcp', `${rest.slice(0, sep)}/${rest.slice(sep + 2)}`);
      }
    } else if (item === 'Web' || item === 'Fetch' || item === 'WebSearch') {
      addRule('read_url', '*');
    } else {
      addDropWarning(item, 'unmapped permission token; grant a supported AGY permission instead.');
      addRule('custom', item);
    }
  }

  return rules;
}
