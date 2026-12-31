import { execSync } from 'node:child_process';
import type { OsCommands, ProviderAdapter, PromptOptions, UnsetEnvOptions } from './os-commands.js';
import { GIT_HELPER_GONE, GIT_HELPER_NO_PASSWORD, GIT_HELPER_NOT_WRITTEN, GIT_HELPER_SHA256, GIT_HELPER_THERE, GIT_HELPER_UNRESTRICTED, escapeDoubleQuoted, escapeGrepPattern, sanitizeSessionId, GIT_LS_REMOTE_OK_MARKER, FLEET_ENV_MARKER, FLEET_TASK_PROMPT_FILE, FLEET_KILL_SURVIVORS_MARKER, unsetEnvSedExpr, envSourceLine, envSourceLineSedExpr, FLEET_ENV_DIR, gitCredentialHelperStem, groupGitCredentialHelpers, gitHelperParamWord, gitResetParamWords } from './os-commands.js';
import type { GitCredentialHelperRegistration } from './os-commands.js';
import { checkedSignIn, signInValueProblem } from './git-sign-in-value.js';
import { escapeShellArg, escapeForDoubleQuotes } from '../utils/shell-escape.js';
import { assertAuthorizedKeyMatch } from './ssh-key-match.js';

/** The SHA-256 of an empty text. */
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

// The two filters below type no backslash: a doubled backslash in a command
// is halved by some transports before the member shell sees it (a native
// Windows process starting Git Bash parses its command line MSVC/cygwin
// style), so awk makes the backslash itself with sprintf("%c", 92).

/** awk filter that single-quote-escapes one line for sh and for GIT_CONFIG_PARAMETERS: ' -> '\'' */
export const SQ_ESCAPE_AWK = `awk 'BEGIN { q = sprintf("%c", 39); r = q sprintf("%c", 92) q q } `
  + `{ n = split($0, a, q); s = a[1]; for (i = 2; i <= n; i++) s = s r a[i]; printf "%s", s }'`;

/**
 * awk filter turning one line into an anchored ERE matching exactly it: each
 * ERE special character goes into its own bracket expression. Prints nothing
 * for a value holding '^' (no bracket form), so the caller removes nothing.
 */
const EXACT_ERE_AWK = `awk '{ sp = "[].*+?(){}|$" sprintf("%c", 92); r = ""; `
  + `for (i = 1; i <= length($0); i++) { c = substr($0, i, 1); if (c == "^") exit; r = r (index(sp, c) ? "[" c "]" : c) } `
  + `printf "^%s$", r }'`;

/**
 * POSIX: remove from the global key `keyArg` (already shell-quoted) ONLY the
 * value equal to `valueExpr` (a double-quoted shell word) -- fleet's legacy
 * helper path -- then the empty reset entry when no non-empty value is left.
 * Any other value stays. Prints the FLEET_LEGACY_HELPER line, exits 0.
 */
export function posixLegacyHelperUnset(keyArg: string, valueExpr: string): string {
  return String.raw`_fleet_k=${keyArg}; _fleet_v=${valueExpr}; `
    + String.raw`_fleet_all=$(git config --global --get-all "$_fleet_k" 2>/dev/null); `
    + String.raw`_fleet_n=$(printf '%s\n' "$_fleet_all" | grep -cxF -- "$_fleet_v"); `
    + String.raw`if [ "$_fleet_n" -gt 0 ]; then `
    + `_fleet_re=$(printf '%s' "$_fleet_v" | ${EXACT_ERE_AWK}); `
    + String.raw`if [ -n "$_fleet_re" ] && git config --global --unset-all "$_fleet_k" "$_fleet_re" 2>/dev/null; then `
    + String.raw`_fleet_kept=$(git config --global --get-all "$_fleet_k" 2>/dev/null | grep -c .); _fleet_r=0; `
    + String.raw`if [ "$_fleet_kept" -eq 0 ]; then git config --global --unset-all "$_fleet_k" '^$' 2>/dev/null && _fleet_r=1; fi; `
    + String.raw`echo "FLEET_LEGACY_HELPER removed=$_fleet_n kept=$_fleet_kept reset_removed=$_fleet_r"; `
    + String.raw`else echo "FLEET_LEGACY_HELPER failed=1"; fi; `
    + String.raw`else echo "FLEET_LEGACY_HELPER removed=0 kept=$(printf '%s\n' "$_fleet_all" | grep -c .) reset_removed=0"; fi; true`;
}

// The member's own fleet bin dir (<home>/.apra-fleet/bin: the member-install
// apra-fleet, dolt, and bd when the installer could not place it on the system
// PATH) is APPENDED, never prepended, so a tool the user already has on PATH
// stays authoritative. $HOME is expanded by the member's own POSIX shell: these
// builders have no probed home to resolve in JS, same as the .local/bin entry.
export const FLEET_BIN_PATH_POSIX = '$HOME/.apra-fleet/bin';
const CLI_PATH = `export PATH="$HOME/.local/bin:$PATH:${FLEET_BIN_PATH_POSIX}" && unset ANTIGRAVITY_SOURCE_METADATA CLAUDE_SOURCE_METADATA COPILOT_SOURCE_METADATA CODEX_SOURCE_METADATA && `;

/**
 * Wrap a bash command string with PID capture.
 * Backgrounds the command in a subshell, emits FLEET_PID:<pid> to stdout
 * immediately (before the inner command produces any output), then waits
 * for the subshell and propagates its exit code.
 */
export function pidWrapUnix(cmd: string): string {
  return `{ ${cmd}; } & _fleet_pid=$!; printf 'FLEET_PID:%s\\n' "$_fleet_pid"; wait "$_fleet_pid"; exit $?`;
}

/** Seconds a POSIX tree kill waits after TERM before it sends KILL. */
export const POSIX_KILL_GRACE_S = 2;

/**
 * POSIX process-tree kill of the command rooted at `pid` (apra-fleet-lqdz.9).
 *
 * Takes only the pids it can tie to `pid` -- never a process name:
 *  1. `_fleet_kill_tree` walks the descendants by parent pid (pgrep -P),
 *     recording every pid (pre-order, so the root comes first).
 *  2. The process group of every recorded pid is collected, except the
 *     killer's own group, its parent's group (a local member's kill shell is
 *     a child of the fleet server; its group must never be signalled) and
 *     groups 0/1. A dispatch runs in a group of its own (an SSH session, or a
 *     detached local spawn), so its group holds a descendant whose parent
 *     already exited (re-parented, invisible to the walk); a grandchild that
 *     started its own group is in the walk while its parent lives, and its
 *     group takes its own children with it.
 *  3. TERM to every group and pid, wait up to POSIX_KILL_GRACE_S for them to
 *     go, then KILL whatever is left; a zombie counts as gone.
 *  4. Print `FLEET_KILL_SURVIVORS:<pids>` -- the pids (from the walk and the
 *     groups) still alive. Ends `; true`: never a non-zero exit.
 * POSIX sh only (pgrep, ps -o pgid=/stat=, kill, sleep).
 */
export function posixTreeKill(pid: number): string {
  const root = String(Math.trunc(pid));
  const ticks = POSIX_KILL_GRACE_S * 10;
  return [
    // A member's login shell may be zsh, which does not word-split $vars.
    '[ -n "${ZSH_VERSION:-}" ] && setopt SH_WORD_SPLIT 2>/dev/null',
    '_fk_all=; _fk_g=',
    '_fleet_kill_tree() { _fk_all="$_fk_all $1"; for _fleet_child in $(pgrep -P "$1" 2>/dev/null); do _fleet_kill_tree "$_fleet_child"; done; }',
    `[ ${root} -gt 1 ] && _fleet_kill_tree ${root}`,
    '_fk_me=$(ps -o pgid= -p $$ 2>/dev/null | tr -d \' \'); _fk_up=$(ps -o pgid= -p $PPID 2>/dev/null | tr -d \' \')',
    'for _fk_p in $_fk_all; do _fk_x=$(ps -o pgid= -p "$_fk_p" 2>/dev/null | tr -d \' \'); '
      + '[ -n "$_fk_x" ] && [ "$_fk_x" -gt 1 ] 2>/dev/null && [ "$_fk_x" != "$_fk_me" ] && [ "$_fk_x" != "$_fk_up" ] || continue; '
      + 'case " $_fk_g " in *" $_fk_x "*) ;; *) _fk_g="$_fk_g $_fk_x";; esac; done',
    '_fk_sig() { for _fk_x in $_fk_g; do kill -s "$1" -- "-$_fk_x" 2>/dev/null; done; for _fk_p in $_fk_all; do kill -s "$1" "$_fk_p" 2>/dev/null; done; }',
    '_fk_live() { _fk_l=; for _fk_p in $_fk_all $(for _fk_x in $_fk_g; do pgrep -g "$_fk_x" 2>/dev/null; done); do '
      + '_fk_s=$(ps -o stat= -p "$_fk_p" 2>/dev/null); case "$_fk_s" in ""|Z*) ;; *) case " $_fk_l " in *" $_fk_p "*) ;; *) _fk_l="$_fk_l $_fk_p";; esac;; esac; done; }',
    '_fk_wait() { _fk_i=0; _fk_live; while [ -n "$_fk_l" ] && [ $_fk_i -lt $1 ]; do sleep 0.1; _fk_i=$((_fk_i+1)); _fk_live; done; }',
    `_fk_sig TERM; _fk_wait ${ticks}`,
    'if [ -n "$_fk_l" ]; then _fk_sig KILL; _fk_wait 10; fi',
    `printf '${FLEET_KILL_SURVIVORS_MARKER}%s\\n' "\${_fk_l# }"; true`,
  ].join('; ');
}

/**
 * Durable per-invocation stdout mirror for a unix dispatch (apra-fleet-6z8.1).
 *
 * The SSH exec channel is NOT a reliable carrier for the CLI's output: when the
 * channel tears down without ever delivering an 'exit' event, ssh2's 'close'
 * still fires and src/services/ssh.ts substitutes code 0, so the dispatcher sees
 * "exit 0, empty stdout" while the remote CLI is in fact still running (live
 * evidence: pid 89858 alive 2+ minutes after the channel resolved). Teeing the
 * CLI's stdout to this file means the real result envelope survives the channel,
 * and can be read back with a fresh exec once the pid actually exits.
 */
export function durableOutputPath(inv: string): string {
  return `/tmp/.fleet-out-${inv.replace(/[^A-Za-z0-9._-]/g, '')}.json`;
}

/** Replace leading ~ with $HOME so paths expand correctly inside double-quoted shell strings. */
function expandHome(p: string): string {
  return p.startsWith('~/') ? `$HOME/${p.slice(2)}` : p === '~' ? '$HOME' : p;
}

/**
 * Escape a path for safe use inside a double-quoted shell string.
 * Preserves $HOME at the start (it must expand on the remote shell),
 * and escapes special characters in the rest of the path.
 */
function shellPath(p: string): string {
  if (p.startsWith('$HOME/') || p === '$HOME') {
    return '$HOME' + escapeDoubleQuoted(p.slice('$HOME'.length));
  }
  return escapeDoubleQuoted(p);
}

export class LinuxCommands implements OsCommands {
  private cachedEnv: Record<string, string> | null = null;

  protected loginShell(): string { return 'bash'; }

  private getCleanEnv(): Record<string, string> {
    if (this.cachedEnv) return this.cachedEnv;
    // Rebuild a pristine env from system defaults + login profiles.
    // env -i strips everything; bash -l sources /etc/profile and ~/.profile
    // which reconstruct PATH etc. We seed HOME, USER, LOGNAME, SHELL so
    // profile scripts (like the ~/.local/bin guard) work correctly.
    const seed = ['HOME', 'USER', 'LOGNAME', 'SHELL']
      .filter(k => process.env[k])
      .map(k => `${k}=${escapeShellArg(process.env[k]!)}`)
      .join(' ');
    const script = `env -i ${seed} ${this.loginShell()} -l -c 'env -0'`;
    const raw = execSync(script, { encoding: 'utf-8' });
    const env: Record<string, string> = {};
    for (const entry of raw.split('\0')) {
      const idx = entry.indexOf('=');
      if (idx > 0) env[entry.slice(0, idx)] = entry.slice(idx + 1);
    }
    this.cachedEnv = env;
    return env;
  }

  // --- Resources ---

  cpuLoad(): string {
    return 'uptime';
  }

  memory(): string {
    return 'free -m';
  }

  disk(folder: string): string {
    return `df -h "${escapeDoubleQuoted(folder)}"`;
  }

  // --- Process check ---

  fleetProcessCheck(folder: string, sessionId?: string, processName?: string): string {
    if (processName === '') return 'echo "idle"';
    const pname = processName ?? 'claude';
    // Use bracket trick plus boundaries to avoid pgrep matching its own grep process
    // or folder names that contain the process name as a substring (e.g. fleet-agy).
    // Note: use POSIX [[:space:]] instead of \s because BSD/macOS pgrep -f does not support \s.
    const bracketName = `(^|/|[[:space:]])[${pname[0]}]${pname.slice(1)}([[:space:]]|$)`;
    // A candidate counts as fleet-launched only when its argv carries the
    // dispatch marker (the prompt file every execute_prompt instruction names)
    // AND it belongs to this member: the session id, or the work folder as the
    // dispatch wrapper quotes it (`cd "<folder>" && ...`). The closing quote
    // anchors the folder, so /x/repo never matches /x/repo-wt; the marker
    // keeps an operator's own CLI in the same folder (or a provider helper
    // carrying the workspace path) out of fleet-busy.
    const owners = [`\\"${escapeGrepPattern(folder)}\\"`];
    if (sessionId) owners.push(escapeGrepPattern(sanitizeSessionId(sessionId)));
    const marker = escapeGrepPattern(FLEET_TASK_PROMPT_FILE);

    return `AGENT_PIDS=$(pgrep -f "${bracketName}" 2>/dev/null); `
      + `if [ -z "$AGENT_PIDS" ]; then echo "idle"; `
      + `else FLEET_PID=$(ps -o pid=,args= -p "$(echo $AGENT_PIDS | tr ' ' ',')" 2>/dev/null `
      + `| grep "${marker}" | grep -E "(${owners.join('|')})" | awk 'NR==1{print $1}'); `
      + `if [ -n "$FLEET_PID" ]; then echo "fleet-busy $FLEET_PID"; `
      + `else echo "other-busy"; fi; fi`;
  }

  // --- Generic agent CLI ---

  agentCommand(provider: ProviderAdapter, args: string): string {
    return `${CLI_PATH}${provider.cliCommand(args)}`;
  }

  agentVersion(provider: ProviderAdapter): string {
    return `${CLI_PATH}${provider.versionCommand()}`;
  }

  installAgent(provider: ProviderAdapter): string {
    return provider.installCommand('linux');
  }

  updateAgent(provider: ProviderAdapter): string {
    return `${CLI_PATH}${provider.updateCommand()}`;
  }

  buildAgentPromptCommand(provider: ProviderAdapter, opts: PromptOptions): string {
    const { folder, fork } = opts;
    const escapedFolder = escapeDoubleQuoted(folder);
    // apra-fleet-lmtg.2: fork mode seeds a NEW session from an existing one's
    // transcript and must not also carry an ordinary resume/session-id flag
    // (mutually exclusive intents). provider.buildPromptCommand()'s own
    // sessionId/resuming branch predates fork descriptors, so when a fork
    // descriptor is present and the provider supports it, build the base
    // command with sessionId/resuming suppressed and splice in the
    // provider's own fork invocation instead. Absent a fork descriptor (or a
    // non-fork-capable provider), behavior is unchanged.
    const forkFlag = (fork && provider.supportsFork?.())
      ? provider.forkFlag?.(fork.sourceSessionId, fork.newSessionId)
      : undefined;
    const providerCmd = forkFlag
      ? `${provider.buildPromptCommand({ ...opts, sessionId: undefined, resuming: undefined })} ${forkFlag}`
      : provider.buildPromptCommand(opts);
    // Provider command starts with `cd "folder" && <cli> ...`
    // Inject PATH prepend after the cd so the binary is findable
    const cdPrefix = `cd "${escapedFolder}" && `;
    let innerCmd: string;
    if (providerCmd.startsWith(cdPrefix)) {
      innerCmd = `${cdPrefix}${CLI_PATH}${providerCmd.slice(cdPrefix.length)}`;
    } else {
      innerCmd = `${CLI_PATH}${providerCmd}`;
    }
    // apra-fleet-6z8.1: mirror the CLI's stdout to a durable per-invocation file
    // so a torn-down SSH channel cannot destroy an otherwise-complete result.
    // `set -o pipefail` (bash and zsh both honour it) keeps the CLI's own exit
    // code authoritative instead of tee's. Only applied when an invocation id is
    // present -- callers without one (unit tests, ad-hoc builds) are unchanged.
    //
    // apra-fleet-8hb.1: `set -o pipefail` is a bash/zsh-ism. `set` is a POSIX
    // "special built-in", so on a dash/ash login shell an unrecognised option
    // to it is a fatal parse error that terminates the *whole* shell outright
    // -- not just that statement -- aborting every dispatch for such members.
    // Probe support inside a `( ... )` subshell first: on dash/ash the probe
    // subshell dies (only that subshell, not the shell running this script)
    // and the `&&` short-circuits, so pipefail is simply never turned on;
    // on bash/zsh the probe succeeds and pipefail is enabled for real,
    // keeping the CLI's own exit code authoritative over tee's exactly as
    // before.
    if (opts.inv) {
      const pipefailGuard = '(set -o pipefail) 2>/dev/null && set -o pipefail; ';
      innerCmd = `${pipefailGuard}${innerCmd} | tee "${durableOutputPath(opts.inv)}"`;
    }
    return this.pidWrap(innerCmd);
  }

  /**
   * The FLEET_PID wrapper both emit paths use (wrapPidCapture and
   * buildAgentPromptCommand). A hook so a subclass whose shell reports a
   * different pid namespace than its kill path needs (WindowsGitBashCommands:
   * MSYS `$!` vs a Windows pid for taskkill) can swap the emitted pid.
   * linux/macOS output is exactly pidWrapUnix's, unchanged.
   */
  protected pidWrap(command: string): string {
    return pidWrapUnix(command);
  }

  // --- Filesystem ---

  mkdir(folder: string): string {
    return `mkdir -p "${escapeDoubleQuoted(folder)}"`;
  }

  readTextFile(destPath: string): string {
    return `cat "${escapeDoubleQuoted(destPath)}"`;
  }

  writeTextFile(destPath: string, content: string): string {
    return `mkdir -p "$(dirname "${escapeDoubleQuoted(destPath)}")" && printf '%s' "${escapeDoubleQuoted(content)}" > "${escapeDoubleQuoted(destPath)}"`;
  }

  readRemoteJson(destPath: string): string {
    const p = expandHome(destPath);
    return `[ -f "${shellPath(p)}" ] && cat "${shellPath(p)}" || echo '{}'`;
  }

  deepMergeJson(destPath: string, newObj: Record<string, unknown>): string {
    const p = expandHome(destPath);
    const sp = shellPath(p);
    const newJson = JSON.stringify(newObj).replace(/'/g, "'\\''");

    const script = `const fs=require("fs");const path=process.argv[1];const newObj=JSON.parse(fs.readFileSync(0,"utf8"));let currentData={};try{currentData=JSON.parse(fs.readFileSync(path,"utf8"))}catch(e){}const deepMerge=(target,source)=>{for(const key in source){if(source[key]&&typeof source[key]==="object"&&!Array.isArray(source[key])){target[key]=deepMerge(target[key]||{},source[key])}else{target[key]=source[key]}}return target};const merged=deepMerge(currentData,newObj);fs.writeFileSync(path,JSON.stringify(merged,null,2));`;

    return `mkdir -p "$(dirname "${sp}")" && printf '%s' '${newJson}' | node -e '${script}' "${sp}"`;
  }

  // --- Auth ---

  credentialFileCheck(destPath: string): string {
    const p = expandHome(destPath);
    return `test -f "${shellPath(p)}" && echo found || echo missing`;
  }

  credentialFileWrite(content: string, destPath: string): string {
    const p = expandHome(destPath);
    const escaped = escapeDoubleQuoted(content);
    return `mkdir -p "$(dirname "${shellPath(p)}")" && printf '%s' "${escaped}" > "${shellPath(p)}" && chmod 600 "${shellPath(p)}"`;
  }

  credentialFileInstall(stagedPath: string, destPath: string): string {
    const p = shellPath(expandHome(destPath));
    const s = escapeShellArg(stagedPath);
    return `mkdir -p "$(dirname "${p}")" && mv -f ${s} "${p}" && chmod 600 "${p}"`;
  }

  credentialFileRemove(destPath: string): string {
    return `rm -f "${shellPath(expandHome(destPath))}"`;
  }

  credentialFileMoveAside(destPath: string, suffix: string): string {
    if (!/^[A-Za-z0-9._-]+$/.test(suffix)) throw new Error('Invalid backup suffix: ' + suffix);
    const p = shellPath(expandHome(destPath));
    return `if [ -f "${p}" ]; then mv -f "${p}" "${p}${suffix}" && echo moved; fi`;
  }

  apiKeyCheck(envVarName?: string): string {
    const varName = envVarName ?? 'ANTHROPIC_API_KEY';
    if (!/^[A-Z_][A-Z0-9_]*$/i.test(varName)) throw new Error('Invalid env var name: ' + varName);
    return `bash -l -c 'echo "\${${varName}:0:10}"'`;
  }

  /** Shell profiles that receive a persisted env var (unsetEnv cleans the same set). */
  protected envProfileFiles(): string[] {
    return ['~/.bashrc', '~/.profile'];
  }

  // The profile line is `export NAME="..." # apra-fleet-managed`: the trailing
  // marker comment tells a fleet-written line apart from one the owner wrote
  // by hand, so the default unsetEnv removes only the fleet's own line.
  persistEnvFileContent(name: string, value: string): string {
    if (!/^[A-Z_][A-Z0-9_]*$/i.test(name)) throw new Error('Invalid env var name: ' + name);
    // `!` is left alone: a sourced file is not history-expanded, so `\!` would keep its backslash.
    return `export ${name}="${escapeForDoubleQuotes(value, false)}" # ${FLEET_ENV_MARKER}\n`;
  }

  /** In-place sed: GNU sed (linux, Git Bash) takes no backup-suffix argument. */
  protected sedInPlace(): string {
    return 'sed -i';
  }

  // Persisting replaces, and keeps the value out of every shell profile
  // (often 0644 under a 0755 home). The staged content is copied into
  // FLEET_ENV_DIR/NAME, created exclusively (set -C) under umask 077, so it is
  // 0600 from the first byte; only then does each profile drop every existing
  // `export NAME=` line (marked or hand-written -- provisioning is an explicit
  // delivery of that var, and this is also the migration of a key an older
  // release wrote into the profile) and any earlier source line, and get one
  // path-only source line. Nothing changes when the staged file is missing or
  // the install fails. A profile whose last line has no newline gets one
  // first, so the source line never fuses onto (and later deletes) it.
  persistEnvFromFile(name: string, filePath: string): string {
    if (!/^[A-Z_][A-Z0-9_]*$/i.test(name)) throw new Error('Invalid env var name: ' + name);
    const q = escapeShellArg(filePath);
    const dir = `"${FLEET_ENV_DIR}"`;
    const tmp = `"${FLEET_ENV_DIR}/.${name}.tmp"`;
    const dest = `"${FLEET_ENV_DIR}/${name}"`;
    const install = `( umask 077 && mkdir -p ${dir} && chmod 700 ${dir} && rm -f ${tmp} && ( set -C; cat ${q} > ${tmp} ) && chmod 600 ${tmp} && mv -f ${tmp} ${dest} )`;
    const sedArgs = `-e '${unsetEnvSedExpr(name, { all: true })}' -e '${envSourceLineSedExpr(name)}'`;
    const line = `'${envSourceLine(name)}'`;
    const profiles = this.envProfileFiles()
      .map(f => `{ ${this.sedInPlace()} ${sedArgs} ${f} 2>/dev/null || true; [ -s ${f} ] && [ -n "$(tail -c1 ${f})" ] && echo >> ${f}; printf '%s\\n' ${line} >> ${f}; }`)
      .join(' && ');
    return `test -f ${q} && ${install} && ${profiles}; _fleet_rc=$?; rm -f ${q}; exit $_fleet_rc`;
  }

  unsetEnv(name: string, opts?: UnsetEnvOptions): string[] {
    if (!/^[A-Z_][A-Z0-9_]*$/i.test(name)) throw new Error('Invalid env var name: ' + name);
    const sedArgs = `-e '${unsetEnvSedExpr(name, opts)}' -e '${envSourceLineSedExpr(name)}'`;
    return [
      ...this.envProfileFiles().map(f => `${this.sedInPlace()} ${sedArgs} ${f} 2>/dev/null || true`),
      `rm -f "${FLEET_ENV_DIR}/${name}"`,
      `unset ${name}`,
    ];
  }

  // --- Git credential helper ---

  gitSignInValueProblem(value: string): string | null {
    return signInValueProblem(value, false);
  }

  gitCredentialHelperWrite(host: string, username: string, token: string, label?: string, _scopeUrl?: string, memberId?: string): string {
    ({ host, username, token } = checkedSignIn({ host, username, token }, false));
    // The helper prints each line with printf '%s\n' '<line>', and is itself
    // written that way: a value is quoted once for each shell that reads it and
    // is never part of a format string. (No echo: some interpret backslashes.)
    const script = ['#!/bin/sh', ...['protocol=https', `host=${host}`, `username=${username}`, `password=${token}`]
      .map((line) => `printf '%s\\n' ${escapeShellArg(line)}`)].map(escapeShellArg).join(' ');
    // $HOME (not `~`) -- `~` is only tilde-expanded by the shell in an UNQUOTED
    // leading position; every use below is inside double quotes (needed for
    // the other interpolated values), which suppresses that expansion.
    // The file is per member AND label and is registered nowhere in git
    // config: git finds it through gitCredentialEnvPrefix() at dispatch time.
    const credFile = `$HOME/${gitCredentialHelperStem(label, memberId)}`;
    // Written to a restricted temp file and moved over the old one: git never
    // reads a half written file, and a failure leaves the old one and says so.
    // Where no temp file can be put in place, the file itself is written.
    return [
      `_fleet_gc="${credFile}"; _fleet_gt="$_fleet_gc.tmp"; _fleet_ok=0; _fleet_un=0; _fleet_direct=1; _fleet_um=$(umask); umask 077`,
      // $1: the file. chmod 600 may fail (no file modes there); the file must be executable though.
      `_fleet_put() { ( : > "$1" ) 2>/dev/null || return 1; chmod 600 "$1" 2>/dev/null || _fleet_un=1; _fleet_direct=0; printf '%s\\n' ${script} > "$1" && { chmod u+x "$1" 2>/dev/null || [ -x "$1" ]; }; }`,
      `rm -f "$_fleet_gt"; if _fleet_put "$_fleet_gt"; then if mv -f "$_fleet_gt" "$_fleet_gc" 2>/dev/null; then _fleet_ok=1; else _fleet_direct=1; fi; fi; rm -f "$_fleet_gt"`,
      `if [ $_fleet_ok = 0 ] && [ $_fleet_direct = 1 ]; then _fleet_un=0; _fleet_put "$_fleet_gc" && _fleet_ok=1; fi; umask "$_fleet_um"`,
      `if [ $_fleet_ok = 0 ]; then echo '${GIT_HELPER_NOT_WRITTEN}' >&2; false; elif [ $_fleet_un = 1 ]; then echo ${GIT_HELPER_UNRESTRICTED}; fi`,
    ].join('; ');
  }

  gitCredentialHelperRemoveLegacyFile(): string {
    // File only -- deliberately no `git config --unset-all`. $HOME (not `~`)
    // for the same reason gitCredentialHelperWrite uses it: `~` is not
    // tilde-expanded inside double quotes.
    return `rm -f "$HOME/.fleet-git-credential"`;
  }

  gitCredentialHelperRead(label?: string, memberId?: string): { command: string; path: string } {
    // Same $HOME-not-`~` reasoning as gitCredentialHelperWrite above: the path
    // is resolved by the member's own shell from $HOME, never by a caller
    // supplying an expansion of its own.
    const credFile = `$HOME/${gitCredentialHelperStem(label, memberId)}`;
    // The helper is an executable script that prints
    // "protocol=/host=/username=/password=" when run with no arguments.
    return { command: `"${credFile}"`, path: credFile };
  }

  gitCredentialHelperRemove(_host: string, label?: string, _scopeUrl?: string, memberId?: string): string {
    const file = `$HOME/${gitCredentialHelperStem(label, memberId)}`;
    return `rm -f "${file}" "${file}.tmp"`;
  }

  gitCredentialHelperDigest(label: string | undefined, memberId: string): string {
    const file = `"$HOME/${gitCredentialHelperStem(label, memberId)}${this.gitHelperSuffix()}"`;
    return `if [ -e ${file} ]; then ${file} | sed -n 's/^password=//p' | tr -d '\\r\\n' `
      + `| { sha256sum 2>/dev/null || shasum -a 256 2>/dev/null || openssl dgst -sha256 -r 2>/dev/null; } `
      // Nothing, or the digest of an empty text: the helper gave no password.
      + `| { read -r _fleet_h _fleet_r; case "$_fleet_h" in ''|${EMPTY_SHA256}) echo '${GIT_HELPER_NO_PASSWORD}' >&2; false;; *) echo "${GIT_HELPER_SHA256}$_fleet_h";; esac; }; else echo ${GIT_HELPER_GONE}; fi`;
  }

  gitCredentialHelperCheck(label: string | undefined, memberId: string): string {
    const file = `$HOME/${gitCredentialHelperStem(label, memberId)}${this.gitHelperSuffix()}`;
    return `if [ -e "${file}" ] || [ -e "${file}.tmp" ]; then echo ${GIT_HELPER_THERE}; else echo ${GIT_HELPER_GONE}; fi`;
  }

  gitCredentialHelperRemoveLegacyGlobal(host: string, label?: string, scopeUrl?: string): string {
    const stem = gitCredentialHelperStem(label);
    const key = escapeShellArg(`credential.${scopeUrl ?? `https://${host}`}.helper`);
    // The legacy release stored the expanded "$HOME/<stem>" as the value.
    return `rm -f "$HOME/${stem}"; ` + posixLegacyHelperUnset(key, `"$HOME/${stem}"`);
  }

  /**
   * Shell command (no quotes of its own, run inside $(...)) printing the member
   * home for helper paths. git.exe needs the Windows form on Git Bash.
   */
  protected gitHelperHomeCommand(): string {
    return `printf '%s' "$HOME"`;
  }

  /** Extension of the helper file ('.bat' where git.exe runs it natively). */
  protected gitHelperSuffix(): string {
    return '';
  }

  gitCredentialEnvPrefix(helpers: GitCredentialHelperRegistration[], memberId: string, resetScopes?: string[]): string {
    const groups = groupGitCredentialHelpers(helpers, memberId);
    const resets = gitResetParamWords(resetScopes);
    if (groups.length === 0) {
      return resets.length === 0 ? '' : `export GIT_CONFIG_PARAMETERS="${resets.join(' ')}"; `;
    }
    // _fleet_gh is the member home, single-quote-escaped twice (see
    // gitHelperParamWord). The words sit in the member shell's double quotes
    // so ${_fleet_gh} expands; inside them '\'' is literal text.
    const words: string[] = [...resets];
    for (const g of groups) {
      words.push(`'credential.${g.scopeUrl}.helper='`);
      for (const stem of g.stems) {
        words.push(gitHelperParamWord(g.scopeUrl, '${_fleet_gh}', `${stem}${this.gitHelperSuffix()}`));
      }
    }
    return `_fleet_gh=$(${this.gitHelperHomeCommand()} | ${SQ_ESCAPE_AWK} | ${SQ_ESCAPE_AWK}); export GIT_CONFIG_PARAMETERS="${words.join(' ')}"; `;
  }

  ghAuthLogin(token: string, hostname = 'github.com'): string {
    const escapedToken = escapeDoubleQuoted(token);
    const escapedHostname = escapeDoubleQuoted(hostname);
    // gh CLI has its own credential store (~/.config/gh/hosts.yml), entirely
    // separate from the git credential helper written above -- gh never reads
    // that file. `gh auth login --with-token` is gh's own non-interactive
    // enrollment path. Best-effort: if `gh` isn't installed, no-op rather than
    // fail the whole VCS auth deployment over an optional CLI.
    return `if command -v gh >/dev/null 2>&1; then echo "${escapedToken}" | gh auth login --hostname "${escapedHostname}" --with-token; else echo "gh CLI not installed -- skipped gh auth login" >&2; fi`;
  }

  // --- SSH key deployment ---

  deploySSHPublicKey(publicKeyLine: string): string[] {
    const escaped = escapeShellArg(publicKeyLine);
    return [
      'mkdir -p ~/.ssh',
      'chmod 700 ~/.ssh',
      'touch ~/.ssh/authorized_keys',
      'chmod 600 ~/.ssh/authorized_keys',
      `echo ${escaped} >> ~/.ssh/authorized_keys`,
    ];
  }

  /**
   * POSIX filter for one authorized_keys file held in shell variable `$_fleet_ak`:
   * grep -vF (literal match, portable to BSD grep -- no `sed -i`) into a temp
   * file in the same directory. grep exits 1 when every line was removed,
   * which is still success; 2 is a real error and leaves the file untouched.
   * `install` is how the filtered copy replaces the original.
   */
  protected filterAuthorizedKeysPosix(keyMatch: string, install: string): string {
    const key = escapeShellArg(keyMatch);
    return `if [ -f "$_fleet_ak" ]; then `
      + `_fleet_tmp="$_fleet_ak.fleet-tmp.$$"; `
      + `grep -vF -- ${key} "$_fleet_ak" > "$_fleet_tmp"; _fleet_rc=$?; `
      + `if [ "$_fleet_rc" -gt 1 ]; then rm -f "$_fleet_tmp"; exit "$_fleet_rc"; fi; `
      + `${install} || { rm -f "$_fleet_tmp"; exit 1; }; `
      + `fi`;
  }

  removeSSHPublicKey(keyMatch: string, memberHome: string): string {
    assertAuthorizedKeyMatch(keyMatch);
    const home = memberHome.replace(/\/+$/, '');
    const akFile = escapeShellArg(`${home}/.ssh/authorized_keys`);
    return `_fleet_ak=${akFile}; `
      + this.filterAuthorizedKeysPosix(keyMatch, 'chmod 600 "$_fleet_tmp" && mv -f "$_fleet_tmp" "$_fleet_ak"');
  }

  // --- Local exec ---

  // apra-fleet-byp: name bash explicitly. Without a shell here, LocalStrategy
  // falls back to Node's `shell: true`, which is /bin/sh -- dash on Debian and
  // Ubuntu. buildAgentPromptCommand emits `set -o pipefail` (see the comment at
  // its `opts.inv` branch), which dash rejects outright:
  //   /bin/sh: 1: set: Illegal option -o pipefail
  // That aborts the command before the CLI ever runs, so every local dispatch
  // on those distros failed with reason='nonzero_exit'.
  cleanExec(command: string): { command: string; env?: Record<string, string>; shell?: string } {
    return { command, env: this.getCleanEnv(), shell: '/bin/bash' };
  }

  // --- Shell ---

  wrapInWorkFolder(folder: string, command: string): string {
    return `cd "${escapeDoubleQuoted(folder)}" && export PATH="$PATH:${FLEET_BIN_PATH_POSIX}" && ${command}`;
  }

  wrapPidCapture(command: string): string {
    return this.pidWrap(command);
  }

  // --- Git ---

  gitCurrentBranch(folder: string): string {
    return `git -C "${escapeDoubleQuoted(folder)}" branch --show-current 2>/dev/null || true`;
  }

  gitRemoteOrigin(folder: string): string {
    const f = escapeDoubleQuoted(folder);
    return `git -C "${f}" remote get-url origin 2>/dev/null || git -C "${f}" config --get remote.origin.url 2>/dev/null || true`;
  }

  gitLsRemoteNonInteractive(url: string): string {
    return `GIT_TERMINAL_PROMPT=0 GCM_INTERACTIVE=never git ls-remote ${escapeShellArg(url)} HEAD && echo ${GIT_LS_REMOTE_OK_MARKER}`;
  }

  httpGetStatusWithBearer(url: string, token: string): string {
    // printf is a shell builtin (sh/dash/bash/zsh), so the token is not on
    // curl's argv; curl reads the header from stdin (-H @-). It is still on
    // the outer `bash -c` argv that runs this string (see os-commands.ts).
    return `printf 'Authorization: Bearer %s\\n' ${escapeShellArg(token)} | curl -sS -o /dev/null -w '%{http_code}' -H @- ${escapeShellArg(url)}`;
  }

  // --- Process management ---

  // apra-fleet-eft.13.3: `kill -9 <pid>` alone only signals that single
  // process. A backgrounded child of an abandoned CLI invocation (e.g. a
  // fixed-port test/dev server the doer started with `&`) keeps running as
  // an orphan holding its port across the dispatch-exception retry
  // (apra-fleet-02s.1, src/tools/execute-prompt.ts), so the retry collides
  // with it and times out again -- the cascade apra-fleet-eft.13 exists to
  // fix. Recursively kill the whole descendant tree (post-order: children
  // before the pid itself), then the pid. Every step is best-effort: pgrep
  // failures (no such pid, pgrep missing) redirect to /dev/null so the loop
  // just sees no children, kill failures (already-exited process) redirect
  // to /dev/null too, and the trailing `; true` guarantees this command
  // never reports a non-zero exit even when the whole tree is already gone.
  //
  // apra-fleet-lqdz.9: the pid walk alone misses a descendant whose parent
  // already exited (re-parented to init), and it only reaches a grandchild
  // that started its own process group while that grandchild's parent is
  // still alive. posixTreeKill also signals every process GROUP the tree's
  // members lead or belong to (never the killer's own group nor its parent's,
  // and never group 0/1), sends TERM first and KILL after a grace period, and
  // prints the pids still alive afterwards (FLEET_KILL_SURVIVORS line).
  killPid(pid: number): string {
    return posixTreeKill(pid);
  }

  // --- GPU activity ---

  gpuProcessCheck(): string {
    // Exits 2 if nvidia-smi not installed. If installed: outputs "busy" when GPU
    // compute processes are running, "idle" otherwise.
    return 'which nvidia-smi >/dev/null 2>&1 || exit 2; '
      + 'COUNT=$(nvidia-smi --query-compute-apps=pid --format=csv,noheader 2>/dev/null | wc -l | tr -d " "); '
      + '[ "${COUNT:-0}" -gt 0 ] && echo "busy" || echo "idle"';
  }

  gpuUtilization(): string {
    // Outputs GPU utilization % (0-100), or empty string if nvidia-smi not available.
    return 'nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits 2>/dev/null | head -1 | tr -d " "';
  }

  // --- Resource output parsing ---

  parseMemory(stdout: string): string {
    const lines = stdout.trim().split('\n');
    const memLine = lines.find(l => l.startsWith('Mem:'));
    if (memLine) {
      const parts = memLine.split(/\s+/);
      return `${parts[2]} MB / ${parts[1]} MB`;
    }
    return stdout.trim();
  }

  parseDisk(stdout: string): string {
    const lines = stdout.trim().split('\n');
    if (lines.length >= 2) {
      return lines[1].trim();
    }
    return stdout.trim();
  }

  // --- Agent provisioning ---

  hashFilesRecursive(dir: string): string {
    return `cd "${escapeDoubleQuoted(dir)}" 2>/dev/null && find . -type f -exec sha256sum {} + 2>/dev/null || true`;
  }
}