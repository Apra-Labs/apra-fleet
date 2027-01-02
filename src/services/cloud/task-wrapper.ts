/**
 * Task wrapper script generator for long-running background commands.
 *
 * Features:
 *   F1: restart_command used on retry runs (e.g. checkpoint resume)
 *   F3: background activity loop touches ~/.fleet-tasks/<taskId>/activity every
 *       activityIntervalSec while the main PID is alive — keeps idle manager from
 *       stopping the instance during active work.
 */
import { cutSecretEnds } from '../../utils/redact-known-secrets.js';
import { escapePowerShellArgInner } from '../../utils/shell-escape.js';

export interface TaskConfig {
  taskId: string;
  command: string;
  restartCommand?: string;  // F1: different cmd on retry (checkpoint resume)
  maxRetries: number;
  activityIntervalSec: number;  // F3: background marker touch interval
  /**
   * Text forms of the secret values substituted into command/restartCommand
   * (knownSecretForms in src/utils/redact-known-secrets.ts). Every line the
   * command writes, and every error the wrapper logs, has each form replaced
   * with [REDACTED] before it reaches task.log. A form containing a line break
   * cannot occur within one log line; its longer lines are masked instead.
   */
  redactForms?: string[];
  /**
   * The spellings whose pieces are masked as well (secretPieceSpellings): an
   * error of a PowerShell the command starts repeats it cut or wrapped. The
   * rules are those of redactSecretPieces, line by line, because the log is
   * written while the task runs, and in every line, because nobody knows yet
   * whether the task will fail.
   */
  pieceForms?: string[];
  /**
   * Windows wrapper only: the shell that runs the command, the same one plain
   * execute_command uses for the member (isPosixShell). 'bash' runs it with
   * the Git Bash executable the launcher passes as -BashExe; 'powershell'
   * (the default) runs it with Invoke-Expression.
   */
  commandShell?: 'powershell' | 'bash';
}

/** The replacement text for a secret value in task.log. */
export const TASK_LOG_REDACTION_MASK = '[REDACTED]';

function lineSafeForms(forms: string[] | undefined): string[] {
  const out = new Set<string>();
  for (const f of forms ?? []) {
    const lines = f.split(/\r?\n/);
    if (lines.length === 1) { if (f) out.add(f); continue; }
    for (const l of lines) if (l.trim().length >= 16 && !l.includes('-----')) out.add(l);
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/** Longer spellings are left out: too much for a script on a command line. */
const PIECE_FORM_MAX = 4096;

/** The bytes of a line that mawk gets at a time. Its line-by-line mode takes up to 4096. */
const MAWK_PART = 4000;

/**
 * The filter of the bash wrapper: redactSecretPieces for one line at a time, in
 * plain awk (gawk, mawk, BusyBox, macOS). Its first argument is a file with one
 * value a line: F and S masked whole, P in pieces, A and E a start and an end that
 * may show next to a cut; "." ends it. Works on bytes (LC_ALL=C).
 * With PART set, a record of exactly PART bytes goes on in the next one.
 * A masked piece holds a group of 4 characters that begins at every 4th
 * position of the line, so only those are looked up in G; W holds the
 * pieces of 8, and X those of 12 whose first 8 are not in W. win() reads through a small copy, because some awks
 * measure the whole line again on every substr.
 */
const MASK_AWK = String.raw`
function worth(s) { gsub(/./, "&\n", s); return distinct(s) > 2 }
function distinct(s,  a, n, i, c, seen) { n = split(s, a, "\n"); c = 0; for (i = 1; i < n; i++) if (!(a[i] in seen)) { seen[a[i]] = 1; c++ } return c }
function plain(s) { return s ~ /^[-_. ]?([A-Z]?[a-z]+|[A-Z]+|[0-9]+)[-_. ]?$/ }
function win(p, n) { if (p < 1) return ""; if (p < cb || p + n > cb + 4000) { cb = p; C = substr(L, p, 4096) } return substr(C, p - cb + 1, n) }
function hit(p) { if (win(p, 8) in W) return 8; if (win(p, 12) in X) return 12; return 0 }
function tail(p) { return index(TAIL, win(p, 1)) } # inside a character of several bytes
function mark(a, b) { if (!(a in mk) || b > mk[a]) mk[a] = b; marks++ }
function left(p,  n) { for (n = AL; n >= 4; n--) if (n <= p && (win(p - n + 1, n) in A)) { mark(p - n + 1, p + 1); return } }
function right(p,  n) { for (n = EL; n >= 4; n--) if (p + n - 1 <= len && (win(p, n) in E)) { mark(p, p + n); return } }
function out(a, b,  n) { for (; a < b; a += n) { n = (b - a > 4000 ? 4000 : b - a); printf "%s", win(a, n) } }
function hide(  i, s, k, q, e, g, np, p, c, d, last, Z) {
  len = length(L); marks = 0; split("", mk); cb = 1; C = substr(L, 1, 4096); e = 1
  for (i = 1; i + 3 <= len; i += 4) {
    if (i + 4 <= e || !(win(i, 4) in G)) continue
    for (s = (i - 4 > e ? i - 4 : e); s <= i; s++) if ((k = hit(s))) {
      e = s + k
      for (q = s + 1; q <= e; q++) if ((k = hit(q)) && q + k > e) e = q + k
      mark(s, e)
      p = s - 1; q = e
      for (g = 1; g <= 3; g++) { while (p > 0 && tail(p)) p--; left(--p); q++; while (q <= len && tail(q)) q++; right(q) }
      break
    }
  }
  for (i = 1; i <= ns; i++) for (p = 1; (k = index(substr(L, p), S[i])); p = q + 1) { q = p + k - 1; mark(q, q + length(S[i])) }
  np = split(L, Z, CUT); p = 1
  for (i = 1; i < np; i++) {
    c = p + length(Z[i]); d = c + 3
    if (win(c, 1) == ".") while (win(d, 1) == ".") d++
    left(c - 1); if (win(c - 1, 1) == " ") left(c - 2)
    right(d); if (win(d, 1) == " ") right(d + 1)
    p = d
  }
  for (q = len; q > 0 && index(" \t\r", substr(L, q, 1)); q--) ;
  left(q)
  match(L, /^[ \t]*([+][ \t]|[0-9]*[ \t]*[|][ \t])?[ \t]*/); right(RLENGTH + 1)
  if (!marks) { print L; return }
  last = 1; e = 0
  for (i = 1; i <= len; i++) if (i in mk) {
    if (e && i <= last) { if (mk[i] > last) last = mk[i]; continue }
    out(last, i); printf "%s", M; last = mk[i]; e = 1
  }
  out(last, len + 1); print ""
}
BEGIN {
  M = "${TASK_LOG_REDACTION_MASK}"; CUT = "[.][.][.]+|\342\200\246| [.] "
  for (i = 128; i < 192; i++) TAIL = TAIL sprintf("%c", i)
  while ((getline l < ARGV[1]) > 0) {
    if (PART && length(l) == PART) { B = B l; continue }
    l = B l; B = ""
    k = substr(l, 1, 1); v = substr(l, 2); n = length(v); done = (l == ".")
    if (k == "F") F[++nf] = v
    else if (k == "S") S[++ns] = v
    else if (k == "A") { A[v] = 1; if (n > AL) AL = n }
    else if (k == "E") { v = substr(v, 4); E[v] = 1; if (n - 3 > EL) EL = n - 3 }
    else if (k == "P") for (i = 1; i + 3 <= n; i++) {
      G[substr(v, i, 4)] = 1; w = substr(v, i, 8)
      if (length(w) == 8 && !plain(w) && worth(w)) { W[w] = 1; continue }
      w = substr(v, i, 12)
      if (length(w) == 12 && worth(w)) X[w] = 1
    }
  }
  if (!done || !nf) exit 3
  ARGV[1] = ""
}
PART && length($0) == PART { B = B $0; next }
{ line(B $0); B = "" }
END { if (B != "") line(B) }
function line(s,  i, p, r) {
  L = s
  for (i = 1; i <= nf; i++) if ((p = index(L, F[i]))) {
    r = ""
    while (p) { r = r substr(L, 1, p - 1) M; L = substr(L, p + length(F[i])); p = index(L, F[i]) }
    L = r L
  }
  hide(); fflush()
}
`;

/**
 * Generate a self-contained bash wrapper script for a long-running task.
 * Commands are base64-encoded to avoid shell escaping issues.
 *
 * The script:
 *   1. Creates ~/.fleet-tasks/<taskId>/ directory
 *   2. Writes PID to task.pid
 *   3. Writes JSON status to status.json
 *   4. Background loop: touches activity file every activityIntervalSec while PID alive (F3)
 *   5. Runs command; on non-zero exit retries up to maxRetries using restartCommand (F1)
 *   6. On success or max retries: updates status.json, removes task.pid
 */
export function generateTaskWrapper(config: TaskConfig): string {
  const cmdB64 = Buffer.from(config.command).toString('base64');
  const restartB64 = Buffer.from(config.restartCommand ?? config.command).toString('base64');
  const taskDir = `$HOME/.fleet-tasks/${config.taskId}`;

  // We build the bash script as an array of lines then join, using
  // plain string concatenation for shell $VAR references to avoid
  // TypeScript template-literal interpolation of ${...}.
  const D = '$';   // single $ — used for bash variable references
  // Secret redaction on write: the command's output passes through one awk
  // process before task.log. The values reach it in an owner-only file, never
  // in an argv. Without a working awk the output is dropped, not shown.
  const forms = lineSafeForms(config.redactForms);
  const pieceForms = (config.pieceForms ?? []).filter((f) => f.length <= PIECE_FORM_MAX);
  const { starts, ends } = cutSecretEnds(pieceForms);
  const maskList = [
    ...forms.map((f) => 'F' + f),
    ...pieceForms.map((f) => (f.length < 16 ? 'S' : 'P') + f),
    ...starts.map((f) => 'A' + f),
    // After a cut mark, so that a task that prints this file shows no end of a value either.
    ...ends.map((f) => 'E...' + f),
    '.',
  ].join('\n') + '\n';
  const decodeTo = (file: string, text: string) =>
    'printf \'%s\' \'' + Buffer.from(text, 'utf-8').toString('base64') + '\' | base64 -d > "' + D + 'TASK_DIR/' + file + '"';
  const redactLines: string[] = forms.length === 0 ? [] : [
    '# Redact the substituted secret values, whole and in pieces, from everything written to task.log',
    decodeTo('mask.list', maskList),
    decodeTo('mask.awk', MASK_AWK),
    '# mawk waits for a full buffer unless told not to (-W interactive): the log would lag',
    '# behind the task. In that mode a line over 4096 bytes or a NUL byte makes mawk 1.3.4',
    '# 20240123 skip output and go on in the middle of a later line, maybe of a secret. So',
    '# it gets its input in parts, without NUL bytes, and mask.awk joins them again.',
    'in_parts() {',
    '  local LC_ALL=C part',
    '  while IFS= read -r -n ' + MAWK_PART + ' part || [ -n "' + D + 'part" ]; do printf \'%s\\n\' "' + D + 'part" || return 1; done',
    '}',
    'MAWK=',
    'case "' + D + '(awk -W version 2>/dev/null < /dev/null || true)" in mawk*) MAWK=1 ;; esac',
    'mask() {',
    '  if [ -z "' + D + 'MAWK" ]; then LC_ALL=C awk -f "' + D + 'TASK_DIR/mask.awk" "' + D + 'TASK_DIR/mask.list"; return; fi',
    '  in_parts | LC_ALL=C awk -W interactive -v PART=' + MAWK_PART + ' -f "' + D + 'TASK_DIR/mask.awk" <(in_parts < "' + D + 'TASK_DIR/mask.list")',
    '}',
    'redact_stream() {',
    '  mask && return 0',
    '  echo "[fleet-task] the rest of the output is not shown: awk is missing or failed, so it could not be checked for secrets"',
    '  cat > /dev/null',
    '}',
    '',
  ];
  // PIPESTATUS: the command's own exit code, whatever the filter returns.
  const runTo = (file: string) => forms.length === 0
    ? 'bash "' + D + 'TASK_DIR/' + file + '" >> "' + D + 'TASK_DIR/task.log" 2>&1 || EXIT_CODE=' + D + '?'
    : 'bash "' + D + 'TASK_DIR/' + file + '" 2>&1 | redact_stream >> "' + D + 'TASK_DIR/task.log" || EXIT_CODE=' + D + '{PIPESTATUS[0]}';
  const lines: string[] = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    '',
    'TASK_ID="' + config.taskId + '"',
    'TASK_DIR="' + taskDir + '"',
    'MAX_RETRIES=' + config.maxRetries,
    'ACTIVITY_INTERVAL=' + config.activityIntervalSec,
    '',
    '# Owner-only: the task files may hold resolved credential values',
    'umask 077',
    'mkdir -p "' + D + 'TASK_DIR"',
    '',
    '# Decode commands from base64 to avoid shell escaping issues. They run',
    '# from owner-only files, never as a bash argument: a resolved secret in',
    '# the command text would otherwise sit in that bash\'s argv (readable via',
    '# ps) for the whole task.',
    'MAIN_CMD=$(printf \'%s\' \'' + cmdB64 + '\' | base64 -d)',
    'RESTART_CMD=$(printf \'%s\' \'' + restartB64 + '\' | base64 -d)',
    'printf \'%s\\n\' "' + D + 'MAIN_CMD" > "' + D + 'TASK_DIR/main.cmd"',
    'printf \'%s\\n\' "' + D + 'RESTART_CMD" > "' + D + 'TASK_DIR/restart.cmd"',
    'unset MAIN_CMD RESTART_CMD',
    '',
    ...redactLines,
    '# Write / update status.json',
    'write_status() {',
    '  local status="' + D + '1"',
    '  local exit_code="' + D + '{2:-null}"',
    '  local retries="' + D + '{3:-0}"',
    '  printf \'{"taskId":"%s","status":"%s","started":"%s","updated":"%s","exitCode":%s,"retries":%s}\\n\' \\',
    '    "' + D + 'TASK_ID" "' + D + 'status" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "' + D + 'exit_code" "' + D + 'retries" \\',
    '    > "' + D + 'TASK_DIR/status.json"',
    '}',
    '',
    'update_status() {',
    '  local status="' + D + '1"',
    '  local exit_code="' + D + '{2:-null}"',
    '  local retries="' + D + '{3:-0}"',
    '  local started',
    // Pure bash: grep/cut to extract started timestamp from our own single-line JSON format.
    // Safe because write_status uses printf + date -u which never produces escaped quotes.
    // Fallback to current date if status.json is missing or the field is absent.
    '  started=$(grep -o \'"started":"[^"]*"\' "' + D + 'TASK_DIR/status.json" 2>/dev/null | head -1 | cut -d\'"\' -f4)',
    '  [ -z "' + D + 'started" ] && started=$(date -u +%Y-%m-%dT%H:%M:%SZ)',
    '  printf \'{"taskId":"%s","status":"%s","started":"%s","updated":"%s","exitCode":%s,"retries":%s}\\n\' \\',
    '    "' + D + 'TASK_ID" "' + D + 'status" "' + D + 'started" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "' + D + 'exit_code" "' + D + 'retries" \\',
    '    > "' + D + 'TASK_DIR/status.json"',
    '}',
    '',
    'write_status "running" null 0',
    '',
    '# Write our PID',
    'echo ' + D + D + ' > "' + D + 'TASK_DIR/task.pid"',
    '',
    '# F3: Background activity marker loop',
    '(',
    '  while kill -0 ' + D + D + ' 2>/dev/null; do',
    '    touch "' + D + 'TASK_DIR/activity"',
    '    sleep ' + D + 'ACTIVITY_INTERVAL',
    '  done',
    ') &',
    'ACTIVITY_PID=' + D + '!',
    '',
    '# Run with retries (F1: use RESTART_CMD after first attempt)',
    'RETRIES=0',
    'EXIT_CODE=0',
    '',
    '# First run: use MAIN_CMD',
    runTo('main.cmd'),
    '',
    'while [ ' + D + 'EXIT_CODE -ne 0 ] && [ ' + D + 'RETRIES -lt ' + D + 'MAX_RETRIES ]; do',
    '  RETRIES=$((' + D + 'RETRIES + 1))',
    '  update_status "retrying" ' + D + 'EXIT_CODE ' + D + 'RETRIES',
    '  echo "[fleet-task] retry ' + D + 'RETRIES/' + D + 'MAX_RETRIES at $(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "' + D + 'TASK_DIR/task.log"',
    '  EXIT_CODE=0',
    '  # F1: use restart command on retries',
    '  ' + runTo('restart.cmd'),
    'done',
    '',
    '# Kill activity loop',
    'kill ' + D + 'ACTIVITY_PID 2>/dev/null || true',
    '',
    '# Remove PID file, the command files and this script (it embeds the command)',
    'rm -f "' + D + 'TASK_DIR/task.pid" "' + D + 'TASK_DIR/main.cmd" "' + D + 'TASK_DIR/restart.cmd" "' + D + 'TASK_DIR/run.sh" "' + D + 'TASK_DIR/mask.list" "' + D + 'TASK_DIR/mask.awk"',
    '',
    'if [ ' + D + 'EXIT_CODE -eq 0 ]; then',
    '  update_status "completed" 0 ' + D + 'RETRIES',
    'else',
    '  update_status "failed" ' + D + 'EXIT_CODE ' + D + 'RETRIES',
    'fi',
    '',
    'exit ' + D + 'EXIT_CODE',
  ];

  return lines.join('\n') + '\n';
}

/**
 * Generate a self-contained PowerShell wrapper script for a long-running
 * task on a Windows member. Mirrors generateTaskWrapper()'s bash script
 * feature-for-feature (status.json shape, task.pid, task.log, F3 activity
 * marker, F1 retry-with-restart-command) so monitor_task's Windows branch
 * (src/tools/monitor-task.ts, already built to read
 * $env:USERPROFILE\.fleet-tasks\<taskId>\{status.json,task.pid,task.log})
 * needs no changes.
 *
 * The launcher (execute-command.ts) writes this script to
 * $env:USERPROFILE\.fleet-tasks\<taskId>\run.ps1 and starts it detached via
 * `Invoke-CimMethod -ClassName Win32_Process -MethodName Create` -- spawning
 * through the WMI provider host (session 0) rather than as a child of the
 * current process, so the task survives the SSH session's job object being
 * torn down when the channel closes (verified live: a plain background
 * launch dies with the SSH channel; Win32_Process.Create does not).
 *
 * The wrapper is PowerShell for every Windows shell; the command itself runs
 * in the member's shell (config.commandShell): Invoke-Expression, or the Git
 * Bash executable passed as -BashExe.
 */
export function generateTaskWrapperWindows(config: TaskConfig): string {
  const cmdB64 = Buffer.from(config.command, 'utf-8').toString('base64');
  const restartB64 = Buffer.from(config.restartCommand ?? config.command, 'utf-8').toString('base64');
  const taskId = escapePowerShellArgInner(config.taskId);
  const bash = config.commandShell === 'bash';
  const forms = lineSafeForms(config.redactForms);
  const pieceForms = (config.pieceForms ?? []).filter((f) => f.length <= PIECE_FORM_MAX);
  const log = '"$TaskDir\\task.log"';

  // One run of the command ($MainCmd or $RestartCmd). Output reaches task.log
  // only through Protect-TaskText when secret values were substituted.
  const runStep = (which: 'Main' | 'Restart', ind: string): string[] => {
    if (bash) {
      // Git Bash member: the command runs under bash, as plain
      // execute_command runs it. $ErrorActionPreference stays Continue, so
      // native stderr merged by 2>&1 is logged, never promoted to a
      // terminating error; the exit code is bash's own.
      return [
        `${ind}try {`,
        `${ind}  & $BashExe --noprofile --norc ($${which}File -replace '\\\\', '/') 2>&1 | ForEach-Object { $t = "$_"; if ($Look -and $Look.IsMatch($t)) { Protect-TaskText $t } else { $t } } | Out-File -FilePath ${log} -Append`,
        `${ind}  $ExitCode = if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } else { 1 }`,
        `${ind}} catch {`,
        `${ind}  Write-TaskError $_`,
        `${ind}  $ExitCode = 1`,
        `${ind}}`,
      ];
    }
    const invoke = forms.length === 0
      ? `Invoke-Expression $${which}Cmd 3>&1 4>&1 5>&1 6>&1 1>> ${log}`
      // Text and messages are redacted before Out-String can wrap them. An
      // error the command merged into its output (2>&1) is logged as its
      // message only: its default text repeats the command line in pieces.
      : `Invoke-Expression $${which}Cmd 3>&1 4>&1 5>&1 6>&1 | ForEach-Object { if ($_ -is [string] -and -not $Look.IsMatch($_)) { $_ } else { Format-TaskItem $_ } } | Out-String -Stream | ForEach-Object { if ($Look.IsMatch($_)) { Protect-TaskText $_ } else { $_ } } | Out-File -FilePath ${log} -Append`;
    return [
      `${ind}try {`,
      `${ind}  $ErrorActionPreference = "Stop"`,
      `${ind}  ${invoke}`,
      `${ind}  $ExitCode = if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } else { 0 }`,
      `${ind}} catch {`,
      `${ind}  Write-TaskError $_`,
      `${ind}  $ExitCode = if ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }`,
      `${ind}} finally {`,
      `${ind}  $ErrorActionPreference = "Continue"`,
      `${ind}}`,
    ];
  };

  const lines: string[] = [
    // The launcher passes the absolute task folder it wrote run.ps1 into.
    // Win32_Process.Create starts this script with the user's registry
    // environment, whose USERPROFILE can differ from the launcher's (the SSH
    // session's): resolving it here again could write status.json and
    // task.pid somewhere the launcher and monitor_task never look.
    // -BashExe: the Git Bash executable that runs the command when
    // commandShell is 'bash' (resolved by the launcher in the member's own
    // shell); unused otherwise.
    'param([string]$TaskDir, [string]$BashExe)',
    "$ErrorActionPreference = 'Continue'",
    `$TaskId = '${taskId}'`,
    'if (-not $TaskDir) { $TaskDir = $PSScriptRoot }',
    'if (-not $TaskDir) { $TaskDir = "$env:USERPROFILE\\.fleet-tasks\\$TaskId" }',
    `$MaxRetries = ${config.maxRetries}`,
    `$ActivityInterval = ${config.activityIntervalSec}`,
    'New-Item -Path $TaskDir -ItemType Directory -Force | Out-Null',
    '',
    '# Decode commands from base64 to avoid script-embedding escaping issues',
    `$MainCmd = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${cmdB64}'))`,
    `$RestartCmd = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${restartB64}'))`,
    '',
    'function Write-TaskStatus($status, $exitCode, $retries, $started) {',
    '  $obj = [ordered]@{',
    '    taskId = $TaskId',
    '    status = $status',
    '    started = $started',
    "    updated = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')",
    '    exitCode = $exitCode',
    '    retries = $retries',
    '  }',
    '  ($obj | ConvertTo-Json -Compress) | Set-Content -Path "$TaskDir\\status.json" -NoNewline',
    '}',
    '',
    '# Redact the substituted secret values from everything written to task.log',
    `$RedactForms = @(foreach ($b in @(${forms.map((f) => `'${Buffer.from(f, 'utf-8').toString('base64')}'`).join(', ')})) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b)) })`,
    '# Mask the pieces of a value that a cut or wrapped error leaves, by the rules of',
    '# redactSecretPieces: 8 characters, 12 of a plain word or number; at a cut or a',
    '# line end the start or end of a value from 4. $Quick finds the few places to',
    '# look at: every piece holds one of its groups of 4 characters.',
    `$PieceForms = @(foreach ($b in @(${pieceForms.map((f) => `'${Buffer.from(f, 'utf-8').toString('base64')}'`).join(', ')})) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b)) })`,
    '$LongForms = @($PieceForms | Where-Object { $_.Length -ge 16 }); $ShortForms = @($PieceForms | Where-Object { $_.Length -lt 16 })',
    "function Test-Plain($s) { $s -cmatch '^[-_. ]?([A-Z]?[a-z]+|[A-Z]+|[0-9]+)[-_. ]?$' }",
    "function Test-Worth($s) { $s -cnotmatch '^(.)\\1*(.)?(\\1|\\2)*$' }",
    '$Quick = $null; $CutStart = $null; $CutEnd = $null',
    'if ($LongForms.Count) {',
    '  $g = New-Object "System.Collections.Generic.Dictionary[string,System.Collections.Generic.HashSet[string]]"',
    '  foreach ($f in $LongForms) { for ($i = 0; $i + 4 -le $f.Length; $i += 4) {',
    '    $a = $f.Substring($i, 1); if (-not $g.ContainsKey($a)) { $g[$a] = New-Object "System.Collections.Generic.HashSet[string]" }',
    '    [void]$g[$a].Add([regex]::Escape($f.Substring($i + 1, 3)))',
    '  } }',
    "  $Quick = New-Object regex ('(?=' + (@(foreach ($a in $g.Keys) { [regex]::Escape($a) + '(?:' + ($g[$a] -join '|') + ')' }) -join '|') + ')'), 'Compiled, CultureInvariant'",
    '}',
    'if ($PieceForms.Count) {',
    '  $heads = @(); $tails = @()',
    '  foreach ($f in $PieceForms) { $n = if ($f.Length -lt 16) { $f.Length - 1 } else { 11 }; for (; $n -ge 4; $n--) {',
    '    $a = $f.Substring(0, $n); $b = $f.Substring($f.Length - $n)',
    '    if ((Test-Worth $a) -and ($n -ge 8 -or -not (Test-Plain $a))) { $heads += $a }',
    '    if ((Test-Worth $b) -and ($n -ge 8 -or -not (Test-Plain $b))) { $tails += $b }',
    '  } }',
    "  $alt = { param($v) '(?:' + (@($v | Sort-Object Length -Descending | Select-Object -Unique | ForEach-Object { [regex]::Escape($_) }) -join '|') + ')' }",
    "  if ($heads.Count) { $CutStart = New-Object regex ((& $alt $heads) + '(?=\\s*$| ?(?:\\.{3}|\\u2026))'), 'Compiled, CultureInvariant' }",
    "  if ($tails.Count) { $CutEnd = New-Object regex ('(?:(?<=(?:\\.{3}|\\u2026) ?)|(?<=^\\s*(?:\\+ |\\d*\\s*\\| )?\\s*))' + (& $alt $tails)), 'Compiled, CultureInvariant' }",
    '}',
    '# $Look: one test that tells for most lines that there is nothing to mask',
    '$Look = $null',
    'if ($RedactForms.Count -or $PieceForms.Count) {',
    '  $any = @(foreach ($f in @($RedactForms) + $ShortForms) { [regex]::Escape($f.Substring(0, [Math]::Min(12, $f.Length))) })',
    '  foreach ($x in $Quick, $CutStart, $CutEnd) { if ($x) { $any += $x.ToString() } }',
    "  $Look = New-Object regex (($any | Select-Object -Unique) -join '|'), 'Compiled, CultureInvariant'",
    '}',
    'function Hide-TaskPieces([string]$Text) {',
    `  foreach ($f in $ShortForms) { $Text = $Text.Replace($f, '${TASK_LOG_REDACTION_MASK}') }`,
    '  if ($Quick) {',
    '    $out = $null; $last = 0; $end = 0',
    '    foreach ($m in $Quick.Matches($Text)) {',
    '      for ($i = [Math]::Max($end, $m.Index - 4); $i -le $m.Index -and $i + 8 -le $Text.Length; $i++) {',
    '        $n = 8; $p = $Text.Substring($i, 8)',
    '        if (Test-Plain $p) { $n = 12; if ($i + 12 -gt $Text.Length) { continue }; $p = $Text.Substring($i, 12) }',
    '        $in = $null; foreach ($f in $LongForms) { if ($f.Contains($p)) { $in = $f; break } }',
    '        if (-not $in -or -not (Test-Worth $p)) { continue }',
    '        while ($i + $n -lt $Text.Length -and $in.Contains($Text.Substring($i, $n + 1))) { $n++ }',
    '        if ($null -eq $out) { $out = New-Object Text.StringBuilder }',
    `        if ($i -gt $last -or $last -eq 0) { [void]$out.Append($Text.Substring($last, $i - $last)); [void]$out.Append('${TASK_LOG_REDACTION_MASK}') }`,
    '        $last = $end = $i + $n; break',
    '      }',
    '    }',
    '    if ($null -ne $out) { $Text = $out.Append($Text.Substring($last)).ToString() }',
    '  }',
    `  if ($CutStart) { $Text = $CutStart.Replace($Text, '${TASK_LOG_REDACTION_MASK}') }`,
    `  if ($CutEnd) { $Text = $CutEnd.Replace($Text, '${TASK_LOG_REDACTION_MASK}') }`,
    '  $Text',
    '}',
    `function Protect-TaskText([string]$Text) {`,
    '  if (-not $Look -or -not $Look.IsMatch($Text)) { return $Text }',
    `  foreach ($f in $RedactForms) { $Text = $Text.Replace($f, '${TASK_LOG_REDACTION_MASK}') }`,
    '  if ($PieceForms.Count) { Hide-TaskPieces $Text } else { $Text }',
    '}',
    '# An error is logged as its message only (a parse error: its positions and',
    '# messages): its default text quotes the command line, which holds the',
    '# substituted values.',
    'function Format-TaskError($Err) {',
    '  if ($Err.Exception -is [System.Management.Automation.ParseException]) {',
    '    $Text = (@($Err.Exception.Errors) | ForEach-Object { "parse error at line $($_.Extent.StartLineNumber) char $($_.Extent.StartColumnNumber): $($_.Message)" }) -join [Environment]::NewLine',
    '  } else { $Text = "$Err" }',
    '  Protect-TaskText $Text',
    '}',
    `function Write-TaskError($Err) { Format-TaskError $Err | Out-File -FilePath ${log} -Append }`,
    'function Format-TaskItem($Item) {',
    '  if ($Item -is [System.Management.Automation.ErrorRecord]) { Format-TaskError $Item }',
    '  elseif ($Item -is [string] -or $Item -is [System.Management.Automation.InformationalRecord] -or $Item -is [System.Management.Automation.InformationRecord]) { Protect-TaskText "$Item" }',
    '  else { $Item }',
    '}',
    '',
    "$StartedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')",
    ...(bash ? [
      '# The command runs under the member\'s Git Bash, from owner-only files',
      'if (-not $BashExe -or -not (Test-Path -LiteralPath $BashExe)) {',
      `  "[fleet-task] the Git Bash executable that runs this member's commands was not found: $BashExe" | Out-File -FilePath ${log} -Append`,
      '  Write-TaskStatus "failed" 1 0 $StartedAt',
      '  Remove-Item -Path "$TaskDir\\run.ps1" -Force -ErrorAction SilentlyContinue',
      '  exit 1',
      '}',
      '$Utf8NoBom = New-Object System.Text.UTF8Encoding $false',
      '$MainFile = Join-Path $TaskDir "main.cmd"',
      '$RestartFile = Join-Path $TaskDir "restart.cmd"',
      '[IO.File]::WriteAllText($MainFile, $MainCmd + [char]10, $Utf8NoBom)',
      '[IO.File]::WriteAllText($RestartFile, $RestartCmd + [char]10, $Utf8NoBom)',
      'Remove-Variable MainCmd, RestartCmd',
    ] : []),
    'Write-TaskStatus "running" $null 0 $StartedAt',
    '',
    '# Write our own PID (this script process, not the CIM launcher call)',
    'Set-Content -Path "$TaskDir\\task.pid" -Value $PID -NoNewline',
    '',
    '# F3: background activity marker loop, mirrors the bash wrapper\'s `kill -0` poll',
    '$ActivityJob = Start-Job -ScriptBlock {',
    '  param($Dir, $ParentPid, $Interval)',
    '  while (Get-Process -Id $ParentPid -ErrorAction SilentlyContinue) {',
    '    Get-Date | Out-File -FilePath "$Dir\\activity" -Force',
    '    Start-Sleep -Seconds $Interval',
    '  }',
    '} -ArgumentList $TaskDir, $PID, $ActivityInterval',
    '',
    '$Retries = 0',
    '$ExitCode = 0',
    '$LASTEXITCODE = $null',
    // PowerShell runStep (Invoke-Expression):
    // Comparing $Error.Count before/after Invoke-Expression (the previous
    // approach) correctly catches failing cmdlets, but $Error accumulates
    // ANY handled/suppressed error during the command's run, not just fatal
    // ones -- a native command that writes to stderr while exiting 0, a
    // cmdlet call using -ErrorAction SilentlyContinue, or a cmdlet error the
    // user's own try/catch already handled all leave a stray $Error entry,
    // so that approach wrongly reported completed work as failed/1 and
    // burned through $MaxRetries re-running commands that already
    // succeeded (verified live). Flipping $ErrorActionPreference to "Stop"
    // for the duration of the user's command instead makes any
    // non-terminating cmdlet error the user did NOT explicitly downgrade
    // (no -ErrorAction override, no enclosing try/catch) throw a real
    // terminating exception, which this try/catch turns into ExitCode 1 --
    // mirroring how the bash wrapper's `bash -c "$MAIN_CMD" || EXIT_CODE=$?`
    // only fails on the child's own real exit status. A command that sets
    // its own -ErrorAction (SilentlyContinue/Continue/Ignore) or that
    // catches its own error keeps running past it, exactly as the user
    // intended, so $ExitCode stays 0 for those cases (verified live).
    // $ErrorActionPreference is reset in `finally` so this scoped
    // strictness never leaks into the wrapper's own bookkeeping
    // (Write-TaskStatus, activity job, etc.) below.
    //
    // The log redirection deliberately merges streams 3/4/5/6 (Warning/
    // Verbose/Debug/Information) into stream 1 (Output) but leaves stream 2
    // (Error) unredirected -- on Windows PowerShell, redirecting a NATIVE
    // command's stderr with *any* stream-2 syntax (*>>, 2>&1, 2>$null, ...)
    // makes PowerShell wrap that stderr text as a non-terminating
    // ErrorRecord, which $ErrorActionPreference = "Stop" above then
    // promotes to a terminating exception -- so a perfectly successful
    // native command that merely logs to stderr (git/npm/curl/etc.) would
    // throw and be reported failed/1 (verified live). Leaving stream 2
    // unredirected sidesteps that reclassification entirely: native stderr
    // just flows to the process's inherited stderr handle as before, and a
    // real cmdlet failure still throws under "Stop" regardless of stream
    // redirection (that promotion is not redirection-triggered). Tradeoff:
    // stderr text from a *successful* native command no longer lands in
    // task.log; a failing NATIVE command's stderr is also lost this way
    // (it throws nothing, so the catch block below never runs) -- only a
    // failing cmdlet's exception detail is captured. Linux's `2>&1` has no
    // such gap. Accepted tradeoff for now (see PR #405 review).
    //
    // In the catch block, $LASTEXITCODE must be checked for TRUTHINESS, not
    // just non-null: after a successful native command sets it to 0, a
    // SUBSEQUENT cmdlet failure in the same $MainCmd (e.g.
    // `git pull; Get-Content missing.json`) throws under "Stop" and lands
    // here with $LASTEXITCODE still the stale 0 from the earlier native
    // call -- `$null -ne 0` is true, so that stale 0 would wrongly report
    // the genuine failure as ExitCode 0 (verified live). `if ($LASTEXITCODE)`
    // treats 0 as falsy and correctly falls through to the exception-implies-
    // failure default of 1, while still preferring a real nonzero native
    // code (e.g. the failure was `cmd /c exit 7`) when one is set.
    ...runStep('Main', ''),
    '',
    'while ($ExitCode -ne 0 -and $Retries -lt $MaxRetries) {',
    '  $Retries++',
    '  Write-TaskStatus "retrying" $ExitCode $Retries $StartedAt',
    "  \"[fleet-task] retry $Retries/$MaxRetries at $((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'))\" | Out-File -FilePath \"$TaskDir\\task.log\" -Append",
    '  $ExitCode = 0',
    '  $LASTEXITCODE = $null',
    ...runStep('Restart', '  '),
    '}',
    '',
    'Stop-Job $ActivityJob -ErrorAction SilentlyContinue | Out-Null',
    'Remove-Job $ActivityJob -ErrorAction SilentlyContinue | Out-Null',
    '# Remove the PID file, the command files and this script (they embed the command)',
    'Remove-Item -Path "$TaskDir\\task.pid", "$TaskDir\\main.cmd", "$TaskDir\\restart.cmd", "$TaskDir\\run.ps1" -Force -ErrorAction SilentlyContinue',
    '',
    'if ($ExitCode -eq 0) {',
    '  Write-TaskStatus "completed" 0 $Retries $StartedAt',
    '} else {',
    '  Write-TaskStatus "failed" $ExitCode $Retries $StartedAt',
    '}',
    '',
    'exit $ExitCode',
  ];

  return lines.join('\n') + '\n';
}
