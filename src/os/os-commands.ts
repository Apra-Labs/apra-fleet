import { escapeDoubleQuoted, escapeWindowsArg, escapeGrepPattern, sanitizeSessionId } from '../utils/shell-escape.js';
import type { ProviderAdapter, PromptOptions as BasePromptOptions } from '../providers/provider.js';
import type { Agent } from '../types.js';

export { escapeDoubleQuoted, escapeWindowsArg, escapeGrepPattern, sanitizeSessionId };
export type { ProviderAdapter };

/** The line gitLsRemoteNonInteractive() prints after a successful ls-remote. */
export const GIT_LS_REMOTE_OK_MARKER = 'FLEET_GIT_LS_REMOTE_OK';

/**
 * Trailing comment on every shell-profile export line the fleet writes
 * (POSIX profiles: linux, macOS, Windows Git Bash). It tells a fleet-written
 * `export NAME=...` line apart from one the machine's owner wrote by hand.
 */
export const FLEET_ENV_MARKER = 'apra-fleet-managed';

/**
 * The prompt file every execute_prompt dispatch names in the CLI instruction
 * ("Your task is described in .fleet-task.md ..."), so it appears in the argv
 * of both the dispatched CLI process and its wrapper shell. fleetProcessCheck
 * keys on it to tell a fleet-launched CLI apart from any other process of the
 * same name (an operator's own interactive session, a provider helper that
 * carries the workspace path, ...). Must equal promptFileName in
 * src/tools/execute-prompt.ts (guarded by tests/member-detail-status.test.ts).
 */
export const FLEET_TASK_PROMPT_FILE = '.fleet-task.md';

/** Marker line a process-tree kill (killPid) prints with the pids it left
 *  alive, space-separated (empty when the whole tree is gone). Parsed by
 *  parseKillSurvivors in src/utils/tree-kill-tracker.ts. */
export const FLEET_KILL_SURVIVORS_MARKER = 'FLEET_KILL_SURVIVORS:';

export interface UnsetEnvOptions {
  /**
   * Remove EVERY `export NAME=` profile line, marked or not. Only for an
   * explicit act of delivering/replacing that variable (provision_llm_auth).
   * Default (false): remove only the lines the fleet marked as its own.
   */
  all?: boolean;
}

/**
 * The sed address+command unsetEnv uses on POSIX profiles. POSIX bracket
 * classes only (no \s, \+, \?) so GNU sed and BSD sed accept the same text.
 * The marker is not anchored with `$`: a profile an editor turned CRLF would
 * otherwise never match.
 */
export function unsetEnvSedExpr(name: string, opts?: UnsetEnvOptions): string {
  if (!/^[A-Z_][A-Z0-9_]*$/i.test(name)) throw new Error('Invalid env var name: ' + name);
  return opts?.all
    ? `/export ${name}=/d`
    : `/^[[:space:]]*export ${name}=.*# ${FLEET_ENV_MARKER}/d`;
}

/**
 * POSIX members keep a persisted var in its own owner-only file (mode 0600,
 * dir 0700), never in a shared shell profile (often 0644): the profile holds
 * only envSourceLine(), which carries the path and no secret. `$HOME` stays
 * literal -- the member's shell expands it.
 */
export const FLEET_ENV_DIR = '$HOME/.apra-fleet/env';

/** The profile line that loads NAME's owner-only file (no value in it). */
export function envSourceLine(name: string): string {
  if (!/^[A-Z_][A-Z0-9_]*$/i.test(name)) throw new Error('Invalid env var name: ' + name);
  const f = `"${FLEET_ENV_DIR}/${name}"`;
  return `if [ -r ${f} ]; then . ${f}; fi # ${FLEET_ENV_MARKER}`;
}

/** sed address+command that removes envSourceLine(name) (exact name: the closing quote ends it). */
export function envSourceLineSedExpr(name: string): string {
  if (!/^[A-Z_][A-Z0-9_]*$/i.test(name)) throw new Error('Invalid env var name: ' + name);
  return `/\\.apra-fleet\\/env\\/${name}".*# ${FLEET_ENV_MARKER}/d`;
}

/**
 * apra-fleet-lmtg.2: fork descriptor threaded through buildAgentPromptCommand
 * so both POSIX and Windows builders can emit a provider's fork invocation
 * (source-seeded, new-session-id output) instead of the ordinary
 * resume/fresh-session flags that `sessionId`/`resuming` would otherwise
 * produce.
 */
export interface ForkDescriptor {
  /** Existing session id to seed context from -- fed to the provider's
   *  forkFlag() (analogous to the source id a resume flag would reuse). */
  sourceSessionId: string;
  /** Newly minted output session id for the forked conversation, tracked by
   *  the caller (e.g. execute-prompt.ts, for recordKnownSession/bookkeeping).
   *  Passed to the provider's forkFlag() so it is emitted as an explicit
   *  --session-id flag alongside --resume/--fork-session -- the CLI honors a
   *  caller-supplied session id even in fork mode, so we pre-mint it rather
   *  than scraping the id back out of the CLI's response afterward. */
  newSessionId: string;
}

/**
 * PromptOptions extended with an optional fork descriptor. When `fork` is
 * present and the provider is fork-capable (`provider.supportsFork?.()`),
 * buildAgentPromptCommand emits the provider's fork invocation in place of
 * the resume/session-id flags `sessionId`/`resuming` would otherwise
 * produce. When `fork` is absent, generated commands are unchanged.
 */
export interface PromptOptions extends BasePromptOptions {
  fork?: ForkDescriptor;
}

/**
 * The shell a member's OS commands target. Derived from the Agent schema so
 * there is exactly one source of truth for the allowed values (src/types.ts);
 * only meaningful for Windows members today.
 */
export type MemberShell = NonNullable<Agent['shell']>;

/**
 * Platform-specific command builders.
 * Each OS implements this interface — no switch/if on OS outside this module.
 */
export interface OsCommands {
  // --- Resources ---
  cpuLoad(): string;
  memory(): string;
  disk(folder: string): string;

  // --- Process check ---
  /**
   * Member-side probe for a fleet-launched CLI process. Prints exactly one of:
   * `idle` (no process of that name), `fleet-busy <pid>` (a process whose argv
   * carries the fleet dispatch marker FLEET_TASK_PROMPT_FILE AND either the
   * session id or the exact, quoted work folder), or `other-busy` (only
   * unrelated processes of that name -- reported idle by callers).
   */
  fleetProcessCheck(folder: string, sessionId?: string, processName?: string): string;

  // --- Generic agent CLI (provider-agnostic) ---
  agentCommand(provider: ProviderAdapter, args: string): string;
  agentVersion(provider: ProviderAdapter): string;
  installAgent(provider: ProviderAdapter): string;
  updateAgent(provider: ProviderAdapter): string;

  // --- Filesystem ---
  mkdir(folder: string): string;
  readTextFile(destPath: string): string;
  writeTextFile(destPath: string, content: string): string;
  readRemoteJson(destPath: string): string;
  deepMergeJson(destPath: string, newObj: Record<string, unknown>): string;

  // --- Auth ---
  credentialFileCheck(destPath: string): string;
  /** @deprecated carries `content` in the command line -- use credentialFileInstall. */
  credentialFileWrite(content: string, destPath: string): string;
  /**
   * Move a credential file already staged on the member (strategy.writeSecretFile,
   * owner-only) to `destPath`, owner-only. Carries only paths, never content.
   */
  credentialFileInstall(stagedPath: string, destPath: string): string;
  credentialFileRemove(destPath: string): string;
  /** Rename destPath to destPath+suffix when it exists (reversible removal); prints "moved" when it did. */
  credentialFileMoveAside(destPath: string, suffix: string): string;
  apiKeyCheck(envVarName?: string): string;
  /**
   * Persisting an env var on the member is two-step so the VALUE never sits
   * in a command line: persistEnvFileContent() renders the file content
   * (delivered over SFTP/fs, owner-only), then persistEnvFromFile() returns
   * the command that applies it and deletes the file -- it carries only the
   * file path.
   */
  persistEnvFileContent(name: string, value: string): string;
  persistEnvFromFile(name: string, filePath: string): string;
  /**
   * Commands that remove a persisted env var. POSIX shells: the owner-only
   * env file and its profile source line always go; of the export lines, by
   * default only those carrying FLEET_ENV_MARKER (a hand-written export of
   * the same NAME is left in place); `{ all: true }` removes every
   * `export NAME=` line. Windows PowerShell persists to a User env var, which
   * cannot carry a marker -- `all` has no effect there and the caller must
   * decide (from its own delivery record) whether to unset at all.
   */
  unsetEnv(name: string, opts?: UnsetEnvOptions): string[];

  // --- Git credential helper ---
  //
  // The helper FILE is per member AND label (gitCredentialHelperStem) and is
  // never registered in any git config file: no --global, no --local. A
  // per-OS-user (global) registration was shared by every member running as
  // that user and was overwritten by each provision; a clone-local one is
  // invisible to git processes that run in another repository (e.g. bd/dolt
  // pushing through its own bare cache repo). Git finds the helper through
  // gitCredentialEnvPrefix(), which every fleet dispatch to the member
  // prepends (src/services/vcs-git-env.ts).
  /**
   * Why a value cannot be part of a git sign-in on this member (the end of a
   * sentence, without the value), or null. gitCredentialHelperWrite throws then.
   */
  gitSignInValueProblem(value: string): string | null;
  /**
   * Write the helper file for (label, memberId). File only -- touches no git config.
   * Restricted to the user before the content goes in; where that is not
   * possible the file is written all the same and GIT_HELPER_UNRESTRICTED is
   * printed. Fails only when the content was not written.
   */
  gitCredentialHelperWrite(host: string, username: string, token: string, label?: string, scopeUrl?: string, memberId?: string): string;
  /** Delete the helper file for (label, memberId). File only -- touches no git config. */
  gitCredentialHelperRemove(host: string, label?: string, scopeUrl?: string, memberId?: string): string;
  /**
   * Prints one line, GIT_HELPER_GONE or GIT_HELPER_THERE: whether the helper
   * file for (label, memberId) exists. Never its content. Tells whether a
   * remove worked: the remove itself does not report a file that is in use.
   */
  gitCredentialHelperCheck(label: string | undefined, memberId: string): string;
  /**
   * Prints GIT_HELPER_SHA256 and the SHA-256 of the password the helper of
   * (label, memberId) gives to git, or GIT_HELPER_GONE. Never the password.
   */
  gitCredentialHelperDigest(label: string | undefined, memberId: string): string;
  /**
   * Remove a LEGACY helper registered by releases that wrote the per-OS-user
   * global git config: the shared `.fleet-git-credential-<label>` file and, on
   * its `credential.<scope>.helper` key in the global config, ONLY the values
   * fleet itself wrote -- the exact legacy file path (as that release stored
   * it), then the empty reset entry when no non-empty value is left. Any other
   * value (an operator's `!gh auth git-credential`, another tool's helper) is
   * never removed. Only for a legacy entry the member's own record names, and
   * only when no other member runs as the same user on the same host.
   *
   * Always exits 0 and prints one line `FLEET_LEGACY_HELPER removed=<n>
   * kept=<n> reset_removed=<0|1>` (or `FLEET_LEGACY_HELPER failed=1`), parsed
   * by parseLegacyHelperReport(). Values are counted, never echoed: an
   * operator helper can be an inline script carrying a secret.
   */
  gitCredentialHelperRemoveLegacyGlobal(host: string, label?: string, scopeUrl?: string): string;
  /**
   * A statement to prepend to a member command (it ends with its own
   * separator) that makes every git process the command starts use exactly the
   * given fleet helpers for their scopes, through the GIT_CONFIG_PARAMETERS
   * environment variable (the form `git -c` itself uses). Per scope an empty
   * value first resets the inherited helper list, then the helpers follow in
   * the given order -- git uses the first that answers. `resetScopes` are
   * scopes that get ONLY the empty reset value, placed before every helper
   * group (an empty value clears the whole list built so far, so a reset after
   * a member group would wipe it). '' for no helpers and no resets.
   */
  gitCredentialEnvPrefix(helpers: GitCredentialHelperRegistration[], memberId: string, resetScopes?: string[]): string;
  /**
   * Runs the credential helper gitCredentialHelperWrite() deployed, so its
   * `password=<token>` line reaches stdout (apra-fleet-3swo.7.3). `path` is the
   * human-readable helper location for error messages.
   *
   * This command's output carries the PLAINTEXT token and is therefore only
   * ever safe to run server-side (strategy.execCommand inside one tool call).
   * It must never be handed to a caller-visible dispatch -- that stdout
   * round-trip is exactly what the server-side credential handoff replaces.
   */
  gitCredentialHelperRead(label?: string, memberId?: string): { command: string; path: string };

  /** Delete ONLY the pre-label, single-file credential helper
   *  (`.fleet-git-credential`, no label suffix) left behind by installs that
   *  predate labeled credentials. Touches NO git config: the credential-helper
   *  config key is host/scope-scoped rather than label-scoped, so unsetting it
   *  here would clobber whatever credential is CURRENTLY registered for that
   *  host -- see provision-vcs-auth.ts's legacy-migration call site. */
  gitCredentialHelperRemoveLegacyFile(): string;

  /** Log the `gh` CLI itself into GitHub with `token` (persists to gh's own config,
   *  e.g. ~/.config/gh/hosts.yml), independent of the git credential helper above --
   *  `gh` never reads that file. No-ops (does not throw) when `gh` is not installed;
   *  callers should treat this as best-effort. */
  ghAuthLogin(token: string, hostname?: string): string;

  // --- SSH key deployment ---
  deploySSHPublicKey(publicKeyLine: string): string[];
  /**
   * One command that deletes every authorized_keys line containing `keyMatch`
   * (matched as a fixed string, never a regex) from `<memberHome>/.ssh/authorized_keys`
   * and, on Windows administrator accounts, from ProgramData ssh
   * administrators_authorized_keys -- the same files deploySSHPublicKey writes.
   * `memberHome` is the member's home directory resolved in JS
   * (getMemberHomeDir); the command never expands ~ or a home env var for it.
   * `keyMatch` is untrusted: exactly "<type> <base64>" of a real public key
   * (one space, no comment). Every builder throws on anything else
   * (assertAuthorizedKeyMatch) -- an empty or type-only match would delete
   * every line, or every key of that type.
   */
  removeSSHPublicKey(keyMatch: string, memberHome: string): string;

  // --- Local exec ---
  cleanExec(command: string): { command: string; env?: Record<string, string>; shell?: string };

  // --- Shell ---
  wrapInWorkFolder(folder: string, command: string): string;

  /**
   * Wrap a command so it echoes its own root PID (the `FLEET_PID:<pid>`
   * marker already understood by ssh.ts/strategy.ts's stdout scanners) before
   * running. Lets a caller that needs to tree-kill a stuck remote command
   * (apra-fleet-kwx's LocalStrategy fix, mirrored for SSH members) recover a
   * PID to kill even for a plain command that has no PID protocol of its own
   * (unlike buildAgentPromptCommand's provider launches, which already emit
   * this marker).
   */
  wrapPidCapture(command: string): string;

  // --- Prompt building ---
  buildAgentPromptCommand(provider: ProviderAdapter, opts: PromptOptions): string;

  // --- Process management ---
  killPid(pid: number): string;

  // --- Git ---
  gitCurrentBranch(folder: string): string;

  /**
   * Print the `origin` remote's URL for a checkout at `folder`, or NOTHING at
   * all when there is no git repo / no `origin` (an expected, common case --
   * e.g. a member registered before anything was cloned into its work folder).
   * Never fails the command: callers treat empty output as "unknown", not as
   * an error. Falls back to `git config --get remote.origin.url` for the older
   * git builds that predate `remote get-url`.
   */
  gitRemoteOrigin(folder: string): string;

  /**
   * `git ls-remote <url> HEAD` that can never block on a prompt: terminal
   * prompts and Git Credential Manager's interactive UI are both disabled
   * for this one command (GIT_TERMINAL_PROMPT=0, GCM_INTERACTIVE=never), so
   * a missing or rejected credential fails fast instead of hanging. On
   * success the output ends with the line GIT_LS_REMOTE_OK_MARKER; a caller
   * must treat its absence (or a throw) as a failure. `url` must already be
   * validated by the caller -- it is quoted, not trusted.
   */
  gitLsRemoteNonInteractive(url: string): string;

  /**
   * Authenticated HTTPS GET of `url` with `Authorization: Bearer <token>`.
   * Prints ONLY the numeric HTTP status code (e.g. 200, 401) -- never the
   * response body and never the token. On POSIX the header is fed to curl on
   * stdin from the shell's builtin printf, so the token is not on curl's
   * argv; on PowerShell the request runs in-process (no child argv). The
   * command string itself carries the token, so it IS on the argv of the
   * outer `bash -c` / powershell process that runs it, for the length of the
   * request -- the same exposure as gitCredentialHelperWrite. A transport
   * failure prints a non-numeric line or exits non-zero. Only ever run
   * server-side via strategy.execCommand.
   */
  httpGetStatusWithBearer(url: string, token: string): string;

  // --- GPU activity ---
  gpuProcessCheck(): string;  // outputs "busy"|"idle", exits 2 if nvidia-smi not available
  gpuUtilization(): string;   // outputs GPU utilization 0-100 (integer), or empty if unavailable

  // --- Resource output parsing ---
  parseMemory(stdout: string): string;
  parseDisk(stdout: string): string;

  // --- Agent provisioning ---
  /** List "<sha256>  ./<relpath>" for every file under a home-relative dir (recursive). Empty output if dir is missing/empty. */
  hashFilesRecursive(dir: string): string;
}
// --- Git credential helper naming / registration (shared by every OS) ---

/** One fleet helper to register for a credential scope URL. */
export interface GitCredentialHelperRegistration {
  scopeUrl: string;
  label: string;
  /**
   * The legacy per-OS-user file `.fleet-git-credential-<label>` (no member
   * id) an older release wrote, still recorded on the member. Registered only
   * on a scope that also has a member-scoped helper: there the prefix resets
   * the global list, which would otherwise hide it.
   */
  legacy?: boolean;
}

/** Parsed `FLEET_LEGACY_HELPER` line of gitCredentialHelperRemoveLegacyGlobal(). */
export interface LegacyHelperReport {
  /** Fleet's own legacy values removed from the global key. */
  removed: number;
  /** Non-empty values left on the key (not fleet's; never removed). */
  kept: number;
  /** The empty reset entry was removed too (no non-empty value was left). */
  resetRemoved: boolean;
  /** git refused the value-scoped removal; the key was left as it was. */
  failed: boolean;
}

export function parseLegacyHelperReport(output: string): LegacyHelperReport | null {
  const line = String(output ?? '').split(/\r?\n/).reverse().find(l => l.startsWith('FLEET_LEGACY_HELPER '));
  if (!line) return null;
  if (/\bfailed=1\b/.test(line)) return { removed: 0, kept: 0, resetRemoved: false, failed: true };
  const num = (k: string) => { const m = line.match(new RegExp(`\\b${k}=(\\d+)`)); return m ? Number(m[1]) : 0; };
  return { removed: num('removed'), kept: num('kept'), resetRemoved: num('reset_removed') === 1, failed: false };
}

const HELPER_LABEL_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HELPER_MEMBER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** What gitCredentialHelperCheck() prints. */
export const GIT_HELPER_GONE = 'FLEET_GIT_HELPER=gone';
export const GIT_HELPER_THERE = 'FLEET_GIT_HELPER=there';
/** What gitCredentialHelperDigest() prints before the digest. */
export const GIT_HELPER_SHA256 = 'FLEET_GIT_HELPER_SHA256=';
/** What gitCredentialHelperWrite() prints when the file was written but could not be restricted to the user. */
export const GIT_HELPER_UNRESTRICTED = 'FLEET_GIT_HELPER_FILE=unrestricted';
/** What gitCredentialHelperDigest() prints on stderr, with exit code 1, when the helper is there but gave no password. */
export const GIT_HELPER_NO_PASSWORD = 'the git sign-in file on the member gave no password';
/** The end of GIT_HELPER_NOT_WRITTEN; not true when the earlier file was taken away first. */
export const GIT_HELPER_EARLIER_KEPT = '; an earlier file is unchanged';
/** What gitCredentialHelperWrite() prints on stderr, with exit code 1, when the file was not written. */
export const GIT_HELPER_NOT_WRITTEN = `the git sign-in file could not be written on the member (another program may hold it, or the disk is full)${GIT_HELPER_EARLIER_KEPT}`;

/**
 * File name (no directory, no extension) of the helper deployed for one member
 * and label: `.fleet-git-credential-<label>.<memberId>`. Labels never contain
 * '.', so the name is unambiguous. Without a member id it is the legacy
 * per-OS-user name `.fleet-git-credential-<label>` (or `.fleet-git-credential`
 * with no label either), which several members running as one user shared.
 */
export function gitCredentialHelperStem(label?: string, memberId?: string): string {
  if (label !== undefined && !HELPER_LABEL_RE.test(label)) {
    throw new Error(`Refusing to build a credential helper path for unsafe VCS credential label '${label}' (allowed: letters, digits, '_', '-').`);
  }
  if (memberId !== undefined && !HELPER_MEMBER_ID_RE.test(memberId)) {
    throw new Error(`Refusing to build a credential helper path for unsafe member id '${memberId}' (allowed: letters, digits, '_', '-').`);
  }
  const base = label ? `.fleet-git-credential-${label}` : '.fleet-git-credential';
  return memberId ? `${base}.${memberId}` : base;
}

/**
 * A credential scope URL must survive three quoting layers in
 * gitCredentialEnvPrefix (the member shell's double quotes, the single quotes
 * of GIT_CONFIG_PARAMETERS and git's own `key=value` split), so anything but a
 * plain scheme://host[:port][/path] is refused rather than escaped.
 */
export const SAFE_GIT_CREDENTIAL_SCOPE_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[A-Za-z0-9._~:/@%+,;!*()[\]-]+$/;

export function isSafeGitCredentialScope(scopeUrl: string): boolean {
  return SAFE_GIT_CREDENTIAL_SCOPE_RE.test(scopeUrl);
}

/**
 * Group helpers by scope URL, keeping the given order of scopes and of the
 * helpers inside each scope, and validate every scope and label. `stems` are
 * the helper file names (no directory, no extension) in that order: the
 * member's own file, or the legacy per-OS-user file for a `legacy` entry.
 */
export function groupGitCredentialHelpers(helpers: GitCredentialHelperRegistration[], memberId: string): Array<{ scopeUrl: string; stems: string[] }> {
  gitCredentialHelperStem(undefined, memberId);
  const groups: Array<{ scopeUrl: string; stems: string[] }> = [];
  for (const h of helpers) {
    if (!isSafeGitCredentialScope(h.scopeUrl)) {
      throw new Error(`Refusing to register a git credential helper for unsafe scope URL '${h.scopeUrl}' (expected scheme://host[:port][/path] with no quotes, spaces, '$', '=' or backslashes).`);
    }
    const stem = gitCredentialHelperStem(h.label, h.legacy ? undefined : memberId);
    let g = groups.find(x => x.scopeUrl === h.scopeUrl);
    if (!g) { g = { scopeUrl: h.scopeUrl, stems: [] }; groups.push(g); }
    if (!g.stems.includes(stem)) g.stems.push(stem);
  }
  return groups;
}

/**
 * Helper values in GIT_CONFIG_PARAMETERS are `!'<path>'`: git runs a `!`
 * value through the shell, so the quoted path may hold spaces (a plain value
 * is split on them), and a value starting with a quote is not an absolute
 * path, so it needs the `!`. The member home is expanded at run time and
 * single-quote-escaped TWICE (' -> '\'') -- once for that helper shell, once
 * for GIT_CONFIG_PARAMETERS' own single-quoted words -- so a home holding an
 * apostrophe or a space works. The rest of each word is a validated scope
 * and file name that needs no escaping.
 *
 * Returns one GIT_CONFIG_PARAMETERS word for a helper at `<home>/<file>`,
 * given `home2` (the twice-escaped home, as the member shell expands it).
 */
/**
 * The GIT_CONFIG_PARAMETERS words that only reset `scopes` (validated like a
 * helper scope), in order. Each needs no escaping inside the member shell's
 * double quotes.
 */
export function gitResetParamWords(scopes: string[] | undefined): string[] {
  return (scopes ?? []).map(scopeUrl => {
    if (!isSafeGitCredentialScope(scopeUrl)) {
      throw new Error(`Refusing to reset git credential helpers for unsafe scope URL '${scopeUrl}'.`);
    }
    return `'credential.${scopeUrl}.helper='`;
  });
}

export function gitHelperParamWord(scopeUrl: string, home2: string, file: string): string {
  return `'credential.${scopeUrl}.helper=!'\\''${home2}/${file}'\\'''`;
}
