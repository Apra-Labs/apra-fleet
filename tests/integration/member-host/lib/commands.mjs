// Quote-led command cases for the member-host harness: commands whose FIRST
// character is a quote, which a Windows sshd whose default shell is Git Bash
// used to mangle (every argv entry was lost and the bare binary ran). Pure.
// The orchestrator's memberCommandFor now delivers POSIX member commands as
// base64 + eval, so the member must receive the exact argv. Each case echoes
// its argv back so the driver can compare it byte for byte.

import { createHash } from 'node:crypto';

export const QUOTE_LED_CASES = Object.freeze([
  {
    id: 'single-quoted-path',
    title: 'command starting with a single-quoted path',
    command: "'/usr/bin/printf' '%s|%s|%s' alpha 'be ta' gamma",
    expected: 'alpha|be ta|gamma',
  },
  {
    id: 'embedded-double-quotes',
    title: 'command with a double-quoted program and embedded double quotes',
    command: '"/usr/bin/printf" "%s|%s" "a \\"quoted\\" b" c',
    expected: 'a "quoted" b|c',
  },
]);

/**
 * A long command of exactly `totalBytes` ASCII bytes: one double-quoted
 * string that holds almost all of it, then a line printing the string's
 * length and sha256. Remote Git Bash members used to receive commands over
 * ~8KB truncated; both sizes (after the base64 + eval wrap) exceed the 4KB
 * inline limit, so they travel on the SSH channel's stdin.
 */
export function longCommand(totalBytes) {
  const prefix = 's="';
  const suffix = '"; printf \'%s %s\\n\' "${#s}" "$(printf \'%s\' "$s" | sha256sum | cut -d\' \' -f1)"';
  const n = totalBytes - prefix.length - suffix.length;
  let payload = '';
  for (let i = 0; payload.length < n; i++) payload += `w${String(i).padStart(5, '0')} it's-${i % 7} `;
  payload = payload.slice(0, n);
  const command = prefix + payload + suffix;
  const expected = `${payload.length} ${createHash('sha256').update(payload, 'utf8').digest('hex')}`;
  return { command, expected, quoteOpen: prefix.length - 1, quoteClose: prefix.length + payload.length };
}

/**
 * Long-command cases for the Q pass. Each echoes "<length> <sha256>" of its
 * quoted string, so a truncated or reordered payload is caught without
 * printing 12KB back. `label` is what the report records instead of the
 * whole command.
 */
export const LONG_COMMAND_CASES = Object.freeze([
  { id: 'long-6kb', title: 'a ~6KB command reaches the member intact', bytes: 6 * 1024 },
  { id: 'long-12kb', title: 'a ~12KB command with a quoted string crossing the 8KB mark reaches the member intact', bytes: 12 * 1024 },
].map(c => {
  const { command, expected } = longCommand(c.bytes);
  return Object.freeze({ ...c, command, expected, label: `long command (${command.length} bytes)` });
}));

/** Compare what the member echoed with the case's expected argv echo (trailing newlines ignored). */
export function verifyEcho(testCase, output) {
  const got = String(output ?? '').replace(/\r/g, '').replace(/\n+$/, '');
  const ok = got === testCase.expected;
  return { ok, got, expected: testCase.expected };
}

/**
 * A Windows path as Git Bash names it: C:\Users\x -> /c/Users/x. Anything
 * that is not a drive path is returned with forward slashes only.
 */
export function gitBashPath(winPath) {
  const p = String(winPath ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  const m = /^([A-Za-z]):(\/.*)?$/.exec(p);
  return m ? `/${m[1].toLowerCase()}${m[2] || ''}` : p;
}

/**
 * The member's work folder (Git Bash form) under the profile folder the setup
 * script read from the registry (info.home). Falls back to C:\Users\<user>
 * only when the info file carries no home.
 */
export function memberWorkFolder(info) {
  const home = info && info.home ? String(info.home) : `C:\\Users\\${info && info.user}`;
  return `${gitBashPath(home)}/work`;
}

/**
 * The install arguments for the baseline (the previous release) a pass puts
 * on the member before replace-full. The supervisor passes (RFS, and RBS, which
 * rolls back from the RFS backup) need the fleet-sprint runtime the default
 * install ships (~/.apra-fleet/workflows/fleet-sprint/bin/serve.mjs), so they
 * install WITHOUT --workflows none; RF/RB never start a supervisor and keep
 * the core-only install.
 */
export function baselineInstallArgs(pass) {
  switch (pass) {
    case 'RFS':
    case 'RBS':
      return [];
    case 'RF':
    case 'RB':
      return ['--workflows', 'none'];
    default:
      throw new Error(`pass ${pass} installs no baseline`);
  }
}

// ---------------------------------------------------------------------------
// Supervisor and stand-in sprint on the member (RFS / RBS). Every command is
// a Git Bash string; Windows paths are resolved in JS from info.home.
// ---------------------------------------------------------------------------

export const SUPERVISOR_PORT = 8787;
/** The installed fleet-sprint supervisor entry (Git Bash form). */
export const SUPERVISOR_ENTRY = '$HOME/.apra-fleet/workflows/fleet-sprint/bin/serve.mjs';
export const SUPERVISOR_MISSING_MARKER = 'SUPERVISOR-ENTRY-MISSING';
/**
 * Where RFS copies the baseline's fleet-sprint runtime before its
 * replace-full: the member install that replaces the full install carries no
 * fleet-sprint, so RBS starts its supervisor from this copy. The copy keeps
 * the installed layout (workflows/ next to node_modules/): serve.mjs imports
 * bare @apralabs/* packages, which Node resolves by walking up from the
 * script to <install>/node_modules. A copy of workflows/ alone cannot load.
 */
export const SUPERVISOR_COPY_DIR = 'supervisor-runtime';
/** What the copy must contain for serve.mjs to load (relative to the copy root). */
export const SUPERVISOR_COPY_PARTS = Object.freeze(['workflows', 'node_modules']);
/** A package serve.mjs imports (via bin/cli.mjs); its presence proves node_modules was copied. */
export const SUPERVISOR_RUNTIME_PACKAGE = 'node_modules/@apralabs/apra-fleet-workflow';

/**
 * Copies the installed fleet-sprint runtime (workflows/ + node_modules/, the
 * same relative layout) to ~/SUPERVISOR_COPY_DIR and prints `copied` only
 * when serve.mjs and the runtime package it imports are both in the copy.
 */
export function supervisorCopyCommand(fleetHome = '$HOME/.apra-fleet') {
  const dst = `$HOME/${SUPERVISOR_COPY_DIR}`;
  const copies = SUPERVISOR_COPY_PARTS.map(p => `cp -R "${fleetHome}/${p}" "${dst}/${p}"`).join(' && ');
  return `rm -rf "${dst}" && mkdir -p "${dst}" && ${copies} && test -f "${dst}/workflows/fleet-sprint/bin/serve.mjs" && test -d "${dst}/${SUPERVISOR_RUNTIME_PACKAGE}" && echo copied`;
}
/**
 * Copies RFS's runtime copy back into the install (workflows/ + node_modules/,
 * merged over what is there) and prints `restored` when serve.mjs and the
 * runtime package are in place. RBS runs its supervisor from the install's own
 * tree: the install guard (0.4.7+) skips a supervisor whose command line names
 * another path's fleet-sprint script as another install's, so one run from
 * ~/SUPERVISOR_COPY_DIR would not be the target's, and a real full install's
 * supervisor always runs from <install>/workflows.
 */
export function supervisorRestoreCommand(fleetHome = '$HOME/.apra-fleet') {
  const src = `$HOME/${SUPERVISOR_COPY_DIR}`;
  const copies = SUPERVISOR_COPY_PARTS.map(p => `mkdir -p "${fleetHome}/${p}" && cp -R "${src}/${p}/." "${fleetHome}/${p}/"`).join(' && ');
  return `${copies} && test -f "${fleetHome}/workflows/fleet-sprint/bin/serve.mjs" && test -d "${fleetHome}/${SUPERVISOR_RUNTIME_PACKAGE}" && echo restored`;
}
/** The candidate installer, copied to the member home to run its read-only `fleet-se-check`. */
export const CHECK_BIN = 'candidate-check.exe';
export const SPRINT_LOCK_NAME = 'member-host-standin.lock';
/** In the stand-in sprint's command line: the guard counts a lock only when its pid's command line looks like a fleet-sprint run. */
export const STANDIN_SPRINT_TAG = 'fleet-sprint-member-host-standin';

const psq = s => `'${String(s).replace(/'/g, "''")}'`;
const winJoin = (...parts) => parts.map((p, i) => (i === 0 ? String(p).replace(/[\\/]+$/, '') : String(p).replace(/^[\\/]+|[\\/]+$/g, ''))).join('\\');

/** A PowerShell script as a Git Bash command (UTF-16LE base64, -EncodedCommand). */
export function powershellEncoded(script) {
  return `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`;
}

// CreateProcessW with DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP, first with
// CREATE_BREAKAWAY_FROM_JOB (out of the sshd session's job object, which may
// be closed -- killing its processes -- when the session ends), then, if the
// job forbids breakaway, without it. Prints `LAUNCHED rc=<win32 error> pid=<pid>
// breakaway=yes|no`. No WMI: Win32_Process.Create is refused with Access
// denied for a key-auth SSH user.
const LAUNCHER_CS = [
  'using System; using System.Runtime.InteropServices; using System.Text;',
  'public static class MhLaunch {',
  '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] public struct SI { public int cb; public string r; public string d; public string t; public int x, y, xs, ys, xc, yc, fa, f; public short sw, r2; public IntPtr r3, i, o, e; }',
  '  [StructLayout(LayoutKind.Sequential)] public struct PI { public IntPtr hp, ht; public int pid, tid; }',
  '  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inh, uint flags, IntPtr env, string cwd, ref SI si, out PI pi);',
  '  public static string Run(string cmd, string cwd) {',
  '    int last = 0;',
  '    foreach (uint extra in new uint[] { 0x01000000u, 0u }) {',
  '      SI si = new SI(); si.cb = Marshal.SizeOf(typeof(SI)); PI pi;',
  '      if (CreateProcessW(null, new StringBuilder(cmd), IntPtr.Zero, IntPtr.Zero, false, 0x00000008u | 0x00000200u | extra, IntPtr.Zero, cwd, ref si, out pi))',
  '        return "LAUNCHED rc=0 pid=" + pi.pid + " breakaway=" + (extra != 0 ? "yes" : "no");',
  '      last = Marshal.GetLastWin32Error();',
  '    }',
  '    return "LAUNCHED rc=" + last + " pid=0";',
  '  }',
  '}',
].join('\n');

/**
 * Starts `commandLine` detached from the SSH session (see LAUNCHER_CS) and
 * prints `LAUNCHED rc=<n> pid=<pid> breakaway=yes|no`. Whether it outlived
 * the session is checked by the caller in a LATER execute_command.
 * With `flagIfIn` ({ file, flag }), FLAG_SLOT in `commandLine` becomes
 * " <flag>" when `file` contains `flag`, else "" (decided on the member).
 */
export function detachedLaunchCommand(commandLine, cwd, { flagIfIn } = {}) {
  const cmd = flagIfIn
    ? `$fs = ''; if (Select-String -LiteralPath ${psq(flagIfIn.file)} -SimpleMatch -Quiet -Pattern ${psq(flagIfIn.flag)}) { $fs = ${psq(` ${flagIfIn.flag}`)} }; ` +
      `$cmd = ${psq(commandLine)}.Replace(${psq(FLAG_SLOT)}, $fs); `
    : `$cmd = ${psq(commandLine)}; `;
  return powershellEncoded(
    `$ProgressPreference = 'SilentlyContinue'; Add-Type -TypeDefinition ${psq(LAUNCHER_CS)}; ${cmd}` +
    `$line = [MhLaunch]::Run($cmd, ${psq(cwd)}); Write-Output $line; if ($line -notmatch '^LAUNCHED rc=0 ') { exit 1 }`,
  );
}
/** Placeholder that detachedLaunchCommand's flagIfIn fills. */
export const FLAG_SLOT = '@@FLAG@@';

/** pid of a detachedLaunchCommand run, or null when it did not start. */
export function launchedPid(stdout) {
  const m = /^LAUNCHED rc=(\d+) pid=(\d+)(?: breakaway=(?:yes|no))?\s*$/m.exec(String(stdout ?? '').replace(/\r/g, ''));
  return m && m[1] === '0' && m[2] !== '0' ? Number(m[2]) : null;
}

/** Prints the Windows path of node on the member (the launcher needs a full path). */
export const NODE_PATH_COMMAND = 'cygpath -w "$(command -v node)"';

/** Windows path of serve.mjs: the installed tree, or RFS's copy of it. */
export function supervisorServePath(home, fromCopy) {
  return fromCopy
    ? winJoin(home, SUPERVISOR_COPY_DIR, 'workflows', 'fleet-sprint', 'bin', 'serve.mjs')
    : winJoin(home, '.apra-fleet', 'workflows', 'fleet-sprint', 'bin', 'serve.mjs');
}

/**
 * The supervisor's command line for detachedLaunchCommand. The member user's
 * profile variables are set explicitly (not left to whatever environment the
 * launch inherits), so it uses the member's own data dirs.
 * Output goes to <home>\supervisor.log.
 * `foreground`: true adds --foreground; 'slot' leaves FLAG_SLOT for
 * detachedLaunchCommand's flagIfIn to fill on the member. Why: node started by a console-less cmd.exe gets
 * a new console, so its stdio reads as a TTY and a serve.mjs that supports it
 * (0.4.6+) would otherwise detach (its launcher kills the child when /api/health
 * is not up within its timeout). Older serve.mjs rejects the flag.
 */
export function supervisorCommandLine({ node, serve, home, foreground = false, args = [], logName = 'supervisor.log' }) {
  const env = {
    USERPROFILE: home, HOME: home,
    APPDATA: winJoin(home, 'AppData', 'Roaming'), LOCALAPPDATA: winJoin(home, 'AppData', 'Local'),
    TEMP: winJoin(home, 'AppData', 'Local', 'Temp'), TMP: winJoin(home, 'AppData', 'Local', 'Temp'),
  };
  const sets = Object.entries(env).map(([k, v]) => `set "${k}=${v}"`).join(' && ');
  const extra = args.length ? ` ${args.join(' ')}` : '';
  return `cmd.exe /d /s /c "${sets} && "${node}" "${serve}"${foreground === 'slot' ? FLAG_SLOT : foreground ? ` ${SUPERVISOR_FOREGROUND_FLAG}` : ''}${extra} > "${winJoin(home, logName)}" 2>&1"`;
}
export const SUPERVISOR_FOREGROUND_FLAG = '--foreground';

/**
 * Launches the supervisor detached from the SSH session. When the entry
 * script is absent (a core-only install, or no copy) it says so, naming the
 * path, instead of a generic failure. --foreground is passed only when that
 * serve.mjs knows it (it may be the baseline release's). That check runs
 * inside the one encoded launcher: two launchers made the command ~10.6KB,
 * past the ~8KB a member's `bash -c` receives intact (it arrived cut off).
 */
export function supervisorStartCommand({ node, home, fromCopy = false }) {
  const serve = supervisorServePath(home, fromCopy);
  const bashServe = gitBashPath(serve);
  return `if [ ! -f "${bashServe}" ]; then echo "${SUPERVISOR_MISSING_MARKER}: ${bashServe} does not exist on the member (the install shipped no fleet-sprint runtime; install without --workflows none)"; exit 1; fi; ` +
    detachedLaunchCommand(supervisorCommandLine({ node, serve, home, foreground: 'slot' }), home, { flagIfIn: { file: serve, flag: SUPERVISOR_FOREGROUND_FLAG } });
}
/** Largest supervisorStartCommand the harness sends (a Git Bash member's `bash -c` argv corrupts past ~8KB). */
export const SUPERVISOR_START_MAX_CHARS = 7000;

// ---------------------------------------------------------------------------
// DS: the supervisor started through the DETACH code path. --detach is passed
// explicitly, so DS exercises detachSupervisor whatever the TTY heuristic would
// decide on the host (RFS/RBS launches do see a console, hence their
// --foreground slot); only TS covers the no-flag default. The launcher's output
// goes through a node wrapper into a real file: cmd.exe runs DETACHED_PROCESS,
// so node gets a fresh console and a `> file` redirect would stay empty.
// detachOutcome proves the detach branch ran from facts that must ALL hold.
// ---------------------------------------------------------------------------

/** The launcher's own stdout/stderr (written by the wrapper below), under the member home. */
export const DETACH_LAUNCH_OUT = 'supervisor-detach-launch.txt';
/** The launcher's success line (src/supervisor/detach.mjs); it carries the CHILD's pid. */
export const DETACH_STARTED_RE = /supervisor started: pid (\d+)/;
const DETACH_LAUNCH_LOG = '$HOME/.apra-fleet-se/logs/supervisor-launch.log';

/**
 * Runs `serve.mjs <args>` with stdout and stderr on a real file (argv: out
 * file, then the child command). No double quotes or cmd metacharacters, so it
 * travels intact inside the cmd.exe /s /c "..." line.
 */
export const DETACH_WRAPPER_JS = "const fs=require('fs');const fd=fs.openSync(process.argv[1],'w');" +
  "const r=require('child_process').spawnSync(process.execPath,process.argv.slice(2),{stdio:['ignore',fd,fd]});process.exit(r.status?r.status:0)";

/** The detach launch's command line: the wrapper running serve.mjs with an explicit --detach (and the harness port). */
export function detachSupervisorCommandLine({ node, serve, home }) {
  const env = {
    USERPROFILE: home, HOME: home,
    APPDATA: winJoin(home, 'AppData', 'Roaming'), LOCALAPPDATA: winJoin(home, 'AppData', 'Local'),
    TEMP: winJoin(home, 'AppData', 'Local', 'Temp'), TMP: winJoin(home, 'AppData', 'Local', 'Temp'),
  };
  const sets = Object.entries(env).map(([k, v]) => `set "${k}=${v}"`).join(' && ');
  return `cmd.exe /d /s /c "${sets} && "${node}" -e "${DETACH_WRAPPER_JS}" "${winJoin(home, DETACH_LAUNCH_OUT)}" "${serve}" --detach --port ${SUPERVISOR_PORT}"`;
}

/** Launches `serve.mjs --detach` from the SSH session (same entry-missing message as supervisorStartCommand). */
export function detachSupervisorStartCommand({ node, home, fromCopy = false }) {
  const serve = supervisorServePath(home, fromCopy);
  const bashServe = gitBashPath(serve);
  return `rm -f "$HOME/${DETACH_LAUNCH_OUT}"; if [ ! -f "${bashServe}" ]; then echo "${SUPERVISOR_MISSING_MARKER}: ${bashServe} does not exist on the member (the install shipped no fleet-sprint runtime; install without --workflows none)"; exit 1; fi; ` +
    detachedLaunchCommand(detachSupervisorCommandLine({ node, serve, home }), home);
}

/**
 * Evidence for the detach branch, read in a LATER session: waits for the
 * launcher's output to carry its success (or its error) line, then prints it
 * between markers, whether supervisor-launch.log exists, and the pid
 * /api/health answers with.
 */
export function detachEvidenceCommand(seconds = 120) {
  const f = `"$HOME/${DETACH_LAUNCH_OUT}"`;
  const pidSed = "sed -n 's/.*\"pid\": *\\([0-9][0-9]*\\).*/\\1/p'";
  return `i=0; while [ "$i" -lt ${seconds} ] && ! grep -q -e 'supervisor started: pid' -e 'fleet-se serve --detach' ${f} 2>/dev/null; do sleep 1; i=$((i+1)); done; ` +
    `echo LAUNCHER-OUTPUT-BEGIN; cat ${f} 2>&1; echo LAUNCHER-OUTPUT-END; ` +
    `if [ -f "${DETACH_LAUNCH_LOG}" ]; then echo DETACH-LOG exists; else echo DETACH-LOG missing; fi; ` +
    `printf 'HEALTH-PID %s\\n' "$(curl -s -m 3 http://127.0.0.1:${SUPERVISOR_PORT}/api/health | ${pidSed} | head -1)"; exit 0`;
}

/** { childPid, launchLogExists, healthPid } from detachEvidenceCommand output (null / false where absent). */
export function parseDetachEvidence(text) {
  const t = String(text ?? '').replace(/\r/g, '');
  const started = DETACH_STARTED_RE.exec(t);
  const health = /^HEALTH-PID (\d+)\s*$/m.exec(t);
  return {
    childPid: started ? Number(started[1]) : null,
    launchLogExists: /^DETACH-LOG exists\s*$/m.test(t),
    healthPid: health ? Number(health[1]) : null,
  };
}

/**
 * The detach step's verdict. PASS (exit 0, keyline DETACH-OK) only when ALL of:
 * the launch printed a pid, the launcher printed `supervisor started: pid N`,
 * supervisor-launch.log exists, and /api/health's pid equals N (the detached
 * child the launcher printed). A launch that printed no such line is DETACH-FAIL.
 * (The pid the launch command reports is the cmd.exe wrapper's, not the node
 * launcher's, so it is not compared.)
 */
export function detachOutcome(launchText, evidenceText = '') {
  const t = String(launchText ?? '');
  const missing = t.split(/\r?\n/).find(l => l.includes(SUPERVISOR_MISSING_MARKER));
  if (missing) return { exit: 1, keyline: 'DETACH-FAIL', observed: missing.trim() };
  const launcherPid = launchedPid(t);
  if (!launcherPid) return { exit: 1, keyline: 'DETACH-FAIL', observed: launchFailureLine(t) };
  const ev = parseDetachEvidence(evidenceText);
  const problems = [];
  if (!ev.childPid) problems.push('the launcher printed no "supervisor started: pid" line (the detach branch did not run)');
  if (!ev.launchLogExists) problems.push('supervisor-launch.log does not exist');
  if (ev.healthPid === null) problems.push('/api/health answered with no pid');
  else if (ev.childPid && ev.healthPid !== ev.childPid) {
    problems.push(`/api/health pid ${ev.healthPid} is not the child pid ${ev.childPid}`);
  }
  return {
    exit: problems.length ? 1 : 0,
    keyline: problems.length ? 'DETACH-FAIL' : 'DETACH-OK',
    observed: problems.length ? problems.join('; ') : `child pid ${ev.childPid} = /api/health pid; supervisor-launch.log exists`,
  };
}

// ---------------------------------------------------------------------------
// TS: the supervisor started by a Task Scheduler task (one-shot, as the member
// user, no flag). The SSH harness user has no interactive logon, so the task
// may never start: that outcome is TASK-SKIPPED (supervisorTaskOutcome in
// scenarios.mjs), not PASS and not FAIL.
// ---------------------------------------------------------------------------

export const SUPERVISOR_TASK_NAME = 'ApraFleetSupervisorMhTest';
export const SUPERVISOR_TASK_SCRIPT = 'supervisor-task.cmd';

/**
 * Writes <home>\supervisor-task.cmd (the profile variables, then node
 * serve.mjs with NO flag, output to <home>\supervisor-task.log), registers it
 * with `schtasks /Create ... /SC ONCE` as the member user and `/Run`s it.
 * Prints `TS-CREATE rc=<n> <output>` and, when created, `TS-RUN rc=<n>
 * <output>`. PowerShell (encoded), so Git Bash cannot path-mangle the switches.
 */
export function supervisorTaskCreateRunCommand({ node, home, fromCopy = false }) {
  const serve = supervisorServePath(home, fromCopy);
  const env = {
    USERPROFILE: home, HOME: home,
    APPDATA: winJoin(home, 'AppData', 'Roaming'), LOCALAPPDATA: winJoin(home, 'AppData', 'Local'),
    TEMP: winJoin(home, 'AppData', 'Local', 'Temp'), TMP: winJoin(home, 'AppData', 'Local', 'Temp'),
  };
  const lines = ['@echo off', ...Object.entries(env).map(([k, v]) => `set "${k}=${v}"`),
    `"${node}" "${serve}" > "${winJoin(home, 'supervisor-task.log')}" 2>&1`];
  const squash = "-join ' ; '";
  return powershellEncoded([
    "$ProgressPreference = 'SilentlyContinue'",
    `$f = ${psq(winJoin(home, SUPERVISOR_TASK_SCRIPT))}`,
    `Set-Content -LiteralPath $f -Encoding ASCII -Value @(${lines.map(psq).join(', ')})`,
    `$c = schtasks.exe /Create /TN ${SUPERVISOR_TASK_NAME} /TR ('"' + $f + '"') /SC ONCE /ST 23:59 /F 2>&1 | Out-String; $rc = $LASTEXITCODE`,
    `'TS-CREATE rc=' + $rc + ' ' + (($c -split '\\r?\\n' | Where-Object { $_.Trim() }) ${squash})`,
    `if ($rc -eq 0) { $r = schtasks.exe /Run /TN ${SUPERVISOR_TASK_NAME} 2>&1 | Out-String; $rc2 = $LASTEXITCODE; 'TS-RUN rc=' + $rc2 + ' ' + (($r -split '\\r?\\n' | Where-Object { $_.Trim() }) ${squash}) }`,
    'exit 0',
  ].join('; '));
}

/** `TS-STATE <Status ; Last Result ...>` of the task (a later session; read by taskRunState). */
export function supervisorTaskStateCommand() {
  return powershellEncoded([
    "$ProgressPreference = 'SilentlyContinue'",
    `$t = schtasks.exe /Query /TN ${SUPERVISOR_TASK_NAME} /V /FO LIST 2>&1 | ForEach-Object { "$_" } | Out-String`,
    "$keep = $t -split '\\r?\\n' | Where-Object { $_ -match '^(Status|Last Run Time|Last Result|Logon Mode|Run As User|ERROR)' } | ForEach-Object { $_ -replace '\\s{2,}', ' ' }",
    "'TS-STATE ' + ($keep -join ' ; ')",
    'exit 0',
  ].join('; '));
}

/** Deletes the task and its script (always run, even when the task never started). */
export function supervisorTaskDeleteCommand({ home }) {
  return powershellEncoded([
    "$ProgressPreference = 'SilentlyContinue'",
    `$d = schtasks.exe /Delete /TN ${SUPERVISOR_TASK_NAME} /F 2>&1 | Out-String; $rc = $LASTEXITCODE`,
    "'TS-DELETE rc=' + $rc + ' ' + (($d -split '\\r?\\n' | Where-Object { $_.Trim() }) -join ' ; ')",
    `Remove-Item -LiteralPath ${psq(winJoin(home, SUPERVISOR_TASK_SCRIPT))} -Force -ErrorAction SilentlyContinue`,
    'exit 0',
  ].join('; '));
}

/** Installs the candidate (copied to the member home as CHECK_BIN) on the member: DS/TS exercise ITS serve.mjs, not the release's. */
export function candidateInstallCommand() {
  return `chmod +x "$HOME/${CHECK_BIN}" && "$HOME/${CHECK_BIN}" install --force`;
}

/**
 * The supervisor-started step: the launch printed a pid AND, in a LATER
 * execute_command (so it outlived the launching SSH session), the
 * candidate's fleet-se-check reports a supervisor. A missing entry script is
 * reported with its path.
 */
export function supervisorStartOutcome(launchText, checkText = '') {
  const t = String(launchText ?? '');
  const missing = t.split(/\r?\n/).find(l => l.includes(SUPERVISOR_MISSING_MARKER));
  if (missing) return { exit: 1, observed: missing.trim() };
  const pid = launchedPid(t);
  const found = parseFleetSe(checkText).supervisor;
  return {
    exit: pid && found ? 0 : 1,
    observed: pid ? `launched pid ${pid}; fleet-se-check: ${found ? `supervisor pid=${found.pid} port=${found.port}` : String(checkText ?? '').trim().slice(-200) || '(none)'}` : launchFailureLine(t),
  };
}

/**
 * Why a detachedLaunchCommand printed no pid: the PowerShell error MESSAGE line
 * (the tail of a PowerShell error is CategoryInfo / FullyQualifiedErrorId,
 * which hides it), else the LAUNCHED line with its Win32 error code, else the tail.
 */
export function launchFailureLine(text) {
  const lines = String(text ?? '').replace(/\r/g, '').split('\n').map(l => l.trim()).filter(Boolean);
  const pick = lines.find(l => /^LAUNCHED rc=/.test(l))
    ?? lines.find(l => /Invoke-CimMethod|denied|not recognized|cannot|error/i.test(l) && !/^(\+|CategoryInfo|FullyQualifiedErrorId)/.test(l));
  return (pick ?? lines.slice(-3).join(' | ') ?? '').slice(0, 300) || '(no output)';
}

/** The installed sprint entry a real sprint's command line names (Windows path, resolved from home). */
export function installedSprintEntryPath(home) {
  return winJoin(home, '.apra-fleet', 'workflows', 'fleet-sprint', 'bin', 'cli.mjs');
}

/**
 * A long-lived stand-in for a running sprint (no LLM): node idling, its command
 * line naming the installed sprint entry (as a real `node <install>/workflows/
 * fleet-sprint/bin/cli.mjs` run does) plus a tag. The guard (0.4.7+) attributes
 * a sprint to the install only by a path under it; one naming no install path
 * is reported `unverified unattributed` (fail closed), which is not what this
 * step proves. node -e ignores the extra argv.
 */
export function standInSprintCommandLine({ node, home }) {
  return `"${node}" -e "setTimeout(function(){}, 3600000)" "${installedSprintEntryPath(home)}" ${STANDIN_SPRINT_TAG}`;
}

function checkPid(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`bad pid ${pid}`);
  return n;
}

/**
 * Writes the stand-in's sprint lock where the install guard looks
 * (<os.tmpdir()>/apra-fleet-sprint-locks of the member SSH session, the same
 * environment fleet-se-check runs in).
 */
export function sprintLockCommand(pid) {
  const n = checkPid(pid);
  return `node -e "const fs=require('fs'),p=require('path'),d=p.join(require('os').tmpdir(),'apra-fleet-sprint-locks');fs.mkdirSync(d,{recursive:true});fs.writeFileSync(p.join(d,'${SPRINT_LOCK_NAME}'),'${n}')" && ${fleetSeCheckCommand()}`;
}

/** Ends the stand-in and removes its lock, then runs fleetSeCheckCommand. */
export function sprintStopCommand(pid) {
  const n = checkPid(pid);
  return `${powershellEncoded(`$ProgressPreference = 'SilentlyContinue'; Stop-Process -Id ${n} -Force -ErrorAction SilentlyContinue; exit 0`)}; ` +
    `node -e "require('fs').rmSync(require('path').join(require('os').tmpdir(),'apra-fleet-sprint-locks','${SPRINT_LOCK_NAME}'),{force:true})" && ${fleetSeCheckCommand()}`;
}

/** The candidate's read-only fleet-se-check (the install guard's own detection), run from the copy in the member home. */
export function fleetSeCheckCommand() {
  return `"$HOME/${CHECK_BIN}" fleet-se-check`;
}

/** Waits (up to `seconds`) for the supervisor's /api/health, then runs fleetSeCheckCommand. */
export function waitSupervisorUpCommand(seconds = 90) {
  return `i=0; while [ "$i" -lt ${seconds} ] && ! curl -s -m 2 -o /dev/null http://127.0.0.1:${SUPERVISOR_PORT}/api/health; do sleep 1; i=$((i+1)); done; ${fleetSeCheckCommand()}`;
}

/** Graceful stop (POST /api/shutdown with a JSON body), wait until /api/health stops answering, then fleetSeCheckCommand. */
export function supervisorStopCommand() {
  const base = `http://127.0.0.1:${SUPERVISOR_PORT}/api`;
  return `curl -s -m 10 -o /dev/null -X POST ${base}/shutdown -H 'Content-Type: application/json' -d '{}'; ` +
    `i=0; while [ "$i" -lt 60 ] && curl -s -m 2 -o /dev/null ${base}/health; do sleep 1; i=$((i+1)); done; ${fleetSeCheckCommand()}`;
}

/** Parses fleet-se-check output: { ok, supervisor: {pid, port} | null, sprints: [pid] }. */
export function parseFleetSe(stdout) {
  const lines = String(stdout ?? '').replace(/\r/g, '').split('\n').map(l => l.trim());
  const sup = lines.map(l => /^FLEET_SE supervisor pid=(\d+) port=(\d+)/.exec(l)).find(Boolean);
  return {
    ok: lines.includes('FLEET_SE_CHECK ok'),
    supervisor: sup ? { pid: Number(sup[1]), port: Number(sup[2]) } : null,
    sprints: lines.map(l => /^FLEET_SE sprint pid=(\d+)/.exec(l)).filter(Boolean).map(m => Number(m[1])),
    unverified: lines.map(l => /^FLEET_SE sprint pid=(\d+) (?:.* )?unverified\b/.exec(l)).filter(Boolean).map(m => Number(m[1])),
    unattributed: lines.map(l => /^FLEET_SE sprint pid=(\d+) (?:.* )?unattributed\b/.exec(l)).filter(Boolean).map(m => Number(m[1])),
  };
}

/**
 * Verdict for the stand-in sprint detection step. The candidate reads command
 * lines without WMI, so a sprint it sees but cannot verify is exit 1:
 * `unverified` alone means that reader returned nothing; `unverified
 * unattributed` means it read a command line naming no path under the install.
 */
export function sprintDetectionOutcome(stdout, pid) {
  const f = parseFleetSe(stdout);
  const seen = f.sprints.includes(pid);
  const unverified = seen && f.unverified.includes(pid);
  const unattributed = unverified && f.unattributed.includes(pid);
  const observed = !unverified ? ''
    : unattributed ? `sprint pid ${pid} seen but unverified unattributed: its command line was read but names no path under the install`
      : `sprint pid ${pid} seen but unverified: the WMI-free command-line reader did not identify it`;
  return { seen, unverified, unattributed, exit: seen && !unverified ? 0 : 1, observed };
}

/** Whether replace-full's result says it stopped the idle supervisor (src/services/member-fleet-install.ts). */
export function idleSupervisorStoppedNote(text, port = SUPERVISOR_PORT) {
  return String(text ?? '').includes(`the idle fleet-sprint supervisor (port ${port}) was stopped in step 0`);
}

// ---------------------------------------------------------------------------
// Diagnostics (report notes only, never a step verdict).
// ---------------------------------------------------------------------------

/** The per-user task name the product registers (src/services/service-manager/types.ts WINDOWS_TASK_NAME). */
export const SERVICE_TASK_NAME = 'ApraFleet';

/**
 * Why the member's HTTP service is (not) running: the scheduled task's state,
 * last result and logon mode, the HKCU Run fallback entry and the logged-on
 * sessions on the host. PowerShell, so Git Bash cannot path-mangle the
 * `/query` style arguments.
 */
export function serviceDiagCommand() {
  return powershellEncoded([
    "$ProgressPreference = 'SilentlyContinue'",
    `$t = schtasks.exe /query /tn ${SERVICE_TASK_NAME} /v /fo LIST 2>&1 | ForEach-Object { "$_" } | Out-String`,
    "$keep = $t -split '\\r?\\n' | Where-Object { $_ -match '^(Status|Last Run Time|Last Result|Logon Mode|Run As User|Scheduled Task State|ERROR)' } | ForEach-Object { $_ -replace '\\s{2,}', ' ' }",
    "'TASK ' + ($keep -join ' ; ')",
    `$r = reg.exe query 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' /v ${SERVICE_TASK_NAME} 2>&1 | ForEach-Object { "$_" } | Out-String`,
    "'RUNKEY ' + (($r -split '\\r?\\n' | Where-Object { $_.Trim() }) -join ' ; ')",
    "$q = query.exe user 2>&1 | Out-String",
    "'SESSIONS ' + (($q -split '\\r?\\n' | Where-Object { $_.Trim() }) -join ' ; ')",
    'exit 0',
  ].join('; '));
}

/**
 * What the install guard's command-line probe (src/utils/process-utils.ts
 * processCommandLine: Get-CimInstance Win32_Process) gets for `pid` in this
 * SSH session: `CIM-OK <command line>`, `CIM-EMPTY` or `CIM-ERR <message>`.
 */
export function cimProbeCommand(pid) {
  const n = checkPid(pid);
  return powershellEncoded(
    "$ProgressPreference = 'SilentlyContinue'; " +
    `try { $c = (Get-CimInstance Win32_Process -Filter "ProcessId=${n}" -ErrorAction Stop).CommandLine; ` +
    "if ($c) { 'CIM-OK ' + $c } else { 'CIM-EMPTY no command line returned' } } catch { 'CIM-ERR ' + $_.Exception.Message }; exit 0",
  );
}

/**
 * Why a supervisor launch was not seen (report note only): whether the
 * launched pid is still alive (Get-Process, not CIM), the size of the
 * redirect log <home>/supervisor.log, its tail, and the tail of the
 * supervisor's own log (~/.apra-fleet-se/logs/supervisor.log; the harness
 * launches it without FLEET_SE_DATA_DIR) and of its detach launch log
 * (supervisor-launch.log, written only when serve.mjs detached itself).
 */
export function supervisorDiagCommand(pid) {
  const alive = pid && Number(pid) > 0
    ? `${powershellEncoded(`$ProgressPreference = 'SilentlyContinue'; $p = Get-Process -Id ${checkPid(pid)} -ErrorAction SilentlyContinue; if ($p) { 'PID-ALIVE ' + $p.ProcessName } else { 'PID-GONE' }; exit 0`)}; `
    : 'echo "PID-NONE no pid was launched"; ';
  const own = '"$HOME/.apra-fleet-se/logs/supervisor.log"';
  return `${alive}` +
    'printf "REDIRECT-LOG %s\\n" "$(wc -c "$HOME/supervisor.log" 2>&1)";tail -n 5 "$HOME/supervisor.log" 2>&1 | sed "s/^/REDIRECT-TAIL /"; ' +
    `tail -n 8 ${own} 2>&1 | sed "s/^/OWN-LOG /"; ` +
    'tail -n 5 "$HOME/.apra-fleet-se/logs/supervisor-launch.log" 2>&1 | sed "s/^/DETACH-LOG /"; exit 0';
}

/** One report-note line from a diagnostic's output (single line, CLIXML noise dropped, bounded). */
export function diagLine(text, max = 600) {
  return String(text ?? '').replace(/\r/g, '').split('\n').map(l => l.trim())
    .filter(l => l && !l.startsWith('#< CLIXML') && !l.startsWith('<Objs')).join(' | ').slice(0, max) || '(no output)';
}
