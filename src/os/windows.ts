import { defaultWindowsPidWrapper } from './windows-wrapper.js';
export { defaultWindowsPidWrapper as pidWrapWindows };
﻿import { execFileSync } from 'node:child_process';
import type { OsCommands, ProviderAdapter, PromptOptions, UnsetEnvOptions } from './os-commands.js';
import { GIT_HELPER_GONE, GIT_HELPER_NO_PASSWORD, GIT_HELPER_NOT_WRITTEN, GIT_HELPER_SHA256, GIT_HELPER_THERE, GIT_HELPER_UNRESTRICTED, escapeWindowsArg, sanitizeSessionId, FLEET_TASK_PROMPT_FILE, FLEET_KILL_SURVIVORS_MARKER, GIT_LS_REMOTE_OK_MARKER, gitCredentialHelperStem, groupGitCredentialHelpers, gitHelperParamWord, gitResetParamWords } from './os-commands.js';
import type { GitCredentialHelperRegistration } from './os-commands.js';
import { checkedSignIn, signInValueProblem } from './git-sign-in-value.js';
import { escapeBatchMetachars, escapePowerShellArgInner } from '../utils/shell-escape.js';
import { taskInstruction } from '../utils/task-instruction.js';
import { boundChildEnv, describeBoundedEnv } from './child-env-bound.js';
import { logWarn } from '../utils/log-helpers.js';
import { withGoMaxProcsDefault, GO_MAXPROCS_DEFAULT_PWSH } from './go-concurrency.js';
import { windowsExecutable } from './windows-executable.js';
import { assertAuthorizedKeyMatch } from './ssh-key-match.js';

/**
 * Wrap a PowerShell script as a base64 `-EncodedCommand` invocation.
 * Use this for ANY Windows member-bound command instead of sending a raw
 * PowerShell one-liner over strategy.execCommand -- the raw form only works
 * if the member's sshd default shell happens to be PowerShell; on a cmd.exe
 * default it silently produces garbage (apra-fleet-ot2z.10).
 *
 * On PS 5.1, `powershell -EncodedCommand <script>`'s raw exit-code behavior
 * already surfaces most non-terminating cmdlet failures as exit 1 (verified
 * live: Get-Item on a missing path, Set-Content to an unwritable path both
 * already exit 1 with no wrapping at all). The wrapper's actual value here is
 * (a) correctly suppressing exit 1 for a failure the caller genuinely opted
 * out of via an explicit `-ErrorAction SilentlyContinue` on an individual
 * cmdlet (apra-fleet-ot2z.12's real, verified case), and (b) preserving the
 * exit code of a *native* command (e.g. `& "some.bat"`, `icacls ...`) that is
 * the last statement in the script, which would otherwise be masked by the
 * unconditional `exit 0` below. Call sites that intentionally tolerate a
 * failure (e.g. strategy.ts's deleteFiles) pass an explicit `-ErrorAction
 * SilentlyContinue`/`-ErrorAction Stop` on the individual cmdlet, which
 * overrides the global preference for that cmdlet and keeps its original
 * tolerate-missing-path behavior.
 *
 * Before the trailing `exit 0`, `$LASTEXITCODE` is checked and propagated if
 * set and non-zero: without it, a failing native command's exit code would be
 * discarded, since PowerShell's own exit code otherwise falls back to
 * whatever `exit 0` (or `$?` of the last statement, which PowerShell sets to
 * $false whenever *any* error record was written to the error stream during
 * the session -- even one suppressed by -ErrorAction SilentlyContinue on an
 * individual cmdlet) says. That quirk would otherwise turn every
 * intentionally-tolerated failure (e.g. deleteFiles removing an
 * already-gone file) into a false non-zero exit, which is why the fallback
 * stays `exit 0` rather than propagating `$?`.
 */
/**
 * PowerShell statements for fleetProcessCheck, shared by WindowsCommands and
 * WindowsGitBashCommands (both wrap them with wrapPowerShellEncoded). Reads command lines through Win32_Process (on PS 5.1
 * Get-Process objects carry no CommandLine) and keeps if/elseif/else in ONE
 * statement (PS 5.1 rejects `; elseif`). A process counts as fleet-launched
 * only when its command line carries the dispatch marker
 * (FLEET_TASK_PROMPT_FILE) AND the session id or the quoted work folder --
 * .Contains() keeps both literal. Prints idle | fleet-busy <pid> | other-busy.
 */
export function fleetProcessCheckPs(folder: string, sessionId: string | undefined, pname: string): string[] {
  if (!/^[A-Za-z0-9._-]+$/.test(pname)) throw new Error('Invalid process name: ' + pname);
  const lit = (v: string) => escapePowerShellArgInner(v);
  const owners = [`$_.CommandLine.Contains('"${lit(folder)}"')`];
  if (sessionId) owners.push(`$_.CommandLine.Contains('${lit(sanitizeSessionId(sessionId))}')`);
  return [
    `$ProgressPreference = 'SilentlyContinue'`,
    `$procs = @(Get-CimInstance Win32_Process -Filter "Name LIKE '${pname}%'" -ErrorAction SilentlyContinue)`,
    `$fleet = @($procs | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${lit(FLEET_TASK_PROMPT_FILE)}') -and (${owners.join(' -or ')}) })`,
    `if ($procs.Count -eq 0) { echo 'idle' } elseif ($fleet.Count -gt 0) { echo ('fleet-busy ' + $fleet[0].ProcessId) } else { echo 'other-busy' }`,
  ];
}

/**
 * Windows process-tree kill of the command rooted at `pid` (apra-fleet-lqdz.9),
 * as a PowerShell script (killPid wraps it with wrapPowerShellEncoded).
 *
 * Takes only pids tied to `pid`, never a process name:
 *  1. Snapshot Win32_Process and collect the descendants of `pid` by
 *     ParentProcessId, admitting a child only when it was created no earlier
 *     than its parent (Windows reuses pids; a stale ParentProcessId must not
 *     pull an unrelated process in).
 *  2. `taskkill /F /T /PID <pid>` on the root, then `taskkill /F /PID` on each
 *     snapshotted descendant -- that also takes one whose parent already
 *     exited (re-parented), which taskkill /T from the root cannot reach.
 *  3. Print `FLEET_KILL_SURVIVORS:<pids>` with the snapshotted pids still
 *     alive. Ends with exit code 0 whatever taskkill reported.
 */
export function windowsTreeKillScript(pid: number): string {
  const root = String(Math.trunc(pid));
  return [
    `$ErrorActionPreference = 'Continue'`,
    `$ProgressPreference = 'SilentlyContinue'`,
    `$fkRoot = ${root}`,
    `$fkAll = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Select-Object ProcessId, ParentProcessId, CreationDate)`,
    `$fkBorn = @{}; foreach ($p in $fkAll) { $fkBorn[[int]$p.ProcessId] = $p.CreationDate }`,
    `$fkTree = @($fkRoot); $fkNew = $true`,
    `while ($fkNew) { $fkNew = $false; foreach ($p in $fkAll) { $c = [int]$p.ProcessId; $pp = [int]$p.ParentProcessId; `
      + `if ($c -ne $pp -and ($fkTree -contains $pp) -and -not ($fkTree -contains $c) -and ($p.CreationDate -ge $fkBorn[$pp])) { $fkTree += $c; $fkNew = $true } } }`,
    `& taskkill.exe /F /T /PID $fkRoot 2>$null | Out-Null`,
    `foreach ($c in $fkTree) { if ($c -ne $fkRoot) { & taskkill.exe /F /PID $c 2>$null | Out-Null } }`,
    `Start-Sleep -Milliseconds 500`,
    `$fkLeft = @($fkTree | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })`,
    `Write-Output ('${FLEET_KILL_SURVIVORS_MARKER}' + ($fkLeft -join ' '))`,
    `$LASTEXITCODE = 0`,
  ].join('; ');
}

export function wrapPowerShellEncoded(psScript: string): string {
  const guarded = `$ErrorActionPreference = 'Stop'; try { ${psScript}; if ($LASTEXITCODE -ne $null -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; exit 0 } catch { Write-Error $_; exit 1 }`;
  const encoded = Buffer.from(guarded, 'utf16le').toString('base64');
  return `powershell -EncodedCommand ${encoded}`;
}

/**
 * PowerShell: remove from the global key `keyLiteral` (the key text, already
 * '-doubled for a single-quoted literal) ONLY the value equal to `valueExpr`
 * (a PowerShell expression) -- fleet's legacy helper path -- then the empty
 * reset entry when no non-empty value is left. Any other value stays. Values
 * are counted, never echoed. Ends with exit code 0 and one FLEET_LEGACY_HELPER
 * line. The PowerShell counterpart of posixLegacyHelperUnset (linux.ts).
 */
export function powershellLegacyHelperUnset(keyLiteral: string, valueExpr: string): string {
  return `$fk = '${keyLiteral}'; $fv = ${valueExpr}; `
    + `$fall = @(git config --global --get-all $fk 2>$null); `
    + `$fn = @($fall | Where-Object { $_ -ceq $fv }).Count; `
    + `if ($fn -gt 0) { `
    + `$fre = '^' + ($fv -replace '([\\[\\]\\\\.*^$+?(){}|])','\\$1') + '$'; `
    + `git config --global --unset-all $fk $fre 2>$null; `
    + `if ($LASTEXITCODE -eq 0) { `
    + `$fkept = @(git config --global --get-all $fk 2>$null | Where-Object { $_ -ne '' }).Count; $fr = 0; `
    + `if ($fkept -eq 0) { git config --global --unset-all $fk '^$' 2>$null; if ($LASTEXITCODE -eq 0) { $fr = 1 } }; `
    + `"FLEET_LEGACY_HELPER removed=$fn kept=$fkept reset_removed=$fr" `
    + `} else { 'FLEET_LEGACY_HELPER failed=1' } `
    + `} else { $fkept = @($fall | Where-Object { $_ -ne '' }).Count; "FLEET_LEGACY_HELPER removed=0 kept=$fkept reset_removed=0" }; `
    + `$global:LASTEXITCODE = 0`;
}

// The member's own fleet bin dir, APPENDED (see linux.ts FLEET_BIN_PATH_POSIX).
// The standalone installer also appends it to the user Path (cli/user-path.ts);
// a second entry at the end changes nothing, and a --member install adds none.
export const FLEET_BIN_PATH_WINDOWS = '$env:USERPROFILE\\.apra-fleet\\bin';
const CLI_PATH = '$env:Path = "$env:USERPROFILE\\.local\\bin;$env:Path;' + FLEET_BIN_PATH_WINDOWS + '"; \'ANTIGRAVITY_SOURCE_METADATA\',\'CLAUDE_SOURCE_METADATA\',\'COPILOT_SOURCE_METADATA\',\'CODEX_SOURCE_METADATA\' | ForEach-Object { Remove-Item "env:$_" -ErrorAction SilentlyContinue }; ';

/**
 * Wrap PowerShell setup commands and a CLI invocation with PID capture.
 * Uses ProcessStartInfo with UseShellExecute=$false so the child process inherits
 * the parent's file handles (including the stdout pipe fleet's Node.js set up).
 * This works in both interactive and headless (GitHub Actions) environments.
 */
// Normally ~1s; generous headroom for AV-scanned or loaded hosts.
const CLEAN_ENV_TIMEOUT_MS = 30_000;

const MEMINFO_CMD = [
  'Add-Type -TypeDefinition \'using System;using System.Runtime.InteropServices;public class MI{[DllImport("kernel32.dll")]public static extern bool GlobalMemoryStatusEx(ref MS m);[StructLayout(LayoutKind.Sequential)]public struct MS{public uint dwLength;public uint dwMemoryLoad;public ulong ullTotalPhys;public ulong ullAvailPhys;public ulong ullTotalPageFile;public ulong ullAvailPageFile;public ulong ullTotalVirtual;public ulong ullAvailVirtual;public ulong ullAvailExtendedVirtual;}}\'',
  '$m=New-Object MI+MS',
  '$m.dwLength=[uint32][Runtime.InteropServices.Marshal]::SizeOf($m)',
  '[void][MI]::GlobalMemoryStatusEx([ref]$m)',
].join('; ');

export class WindowsCommands implements OsCommands {
  private cachedEnv: Record<string, string> | null = null;

  private getCleanEnv(): Record<string, string> {
    if (this.cachedEnv) return this.cachedEnv;
    // Session-level vars Windows creates at login but doesn't store in registry
    const sessionVars = [
      'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'COMPUTERNAME',
      'APPDATA', 'LOCALAPPDATA', 'ProgramData', 'PUBLIC', 'ALLUSERSPROFILE',
      'SystemRoot', 'SystemDrive',
      'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
      'CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432',
    ];
    const sessionBlock = sessionVars
      .map(v => `$v=[Environment]::GetEnvironmentVariable('${v}','Process');if($v){$a['${v}']=$v}`)
      .join(';');
    const script = [
      "$m=[Environment]::GetEnvironmentVariables('Machine')",
      "$u=[Environment]::GetEnvironmentVariables('User')",
      '$a=@{}',
      'foreach($k in $m.Keys){$a[$k]=$m[$k]}',
      "foreach($k in $u.Keys){if($k -ieq 'Path' -and $a.ContainsKey('Path')){$a['Path']=$a['Path']+';'+$u[$k]}else{$a[$k]=$u[$k]}}",
      sessionBlock,
      '$a|ConvertTo-Json -Compress',
    ].join('; ');
    // -EncodedCommand, not an inline `-c` string: on some hosts PowerShell 5.1
    // hangs forever (0 CPU) on an inline command of ~2000+ chars, and this
    // script is ~2300. A blocking execSync with no timeout then freezes the
    // whole fleet server. -NoProfile keeps profile output out of the JSON.
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    // Absolute path, resolved outside the try so a missing PowerShell surfaces
    // its own E-WINDOWS-EXECUTABLE-NOT-FOUND error (see windows-executable.ts).
    const powershell = windowsExecutable('powershell.exe');
    let result: string;
    try {
      result = execFileSync(
        powershell,
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        { encoding: 'utf-8', windowsHide: true, timeout: CLEAN_ENV_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      const reason = e.code === 'ETIMEDOUT' ? `timed out after ${CLEAN_ENV_TIMEOUT_MS}ms` : e.message;
      throw new Error(`Failed to read the Windows environment via powershell.exe: ${reason}`);
    }
    // Machine Path + ';' + User Path above routinely duplicates entries, and
    // every spawn copies the whole block into the child (and git copies it
    // again from bd/dolt). Bound it -- see child-env-bound.ts and
    // docs/troubleshooting.md ("Not enough memory resources").
    const { env, report } = boundChildEnv(JSON.parse(result.trim()) as Record<string, string>);
    if (report.dropped.length || report.overCap) logWarn('clean_env', describeBoundedEnv(report));
    // GOMAXPROCS default for bd/dolt on Windows (only when unset) -- see go-concurrency.ts.
    this.cachedEnv = withGoMaxProcsDefault(env);
    return this.cachedEnv;
  }

  // --- Resources ---

  cpuLoad(): string {
    return MEMINFO_CMD + '; Write-Output ("cpu:" + $m.dwMemoryLoad + "%")';
  }

  memory(): string {
    return MEMINFO_CMD + '; Write-Output ([math]::Round(($m.ullTotalPhys - $m.ullAvailPhys)/1MB).ToString() + " MB / " + [math]::Round($m.ullTotalPhys/1MB).ToString() + " MB")';
  }

  disk(folder: string): string {
    const drive = escapeWindowsArg(folder.charAt(0));
    return `$d=[System.IO.DriveInfo]::new('${drive}'); $d.Name + ' ' + [math]::Round($d.AvailableFreeSpace/1GB).ToString() + 'GB free / ' + [math]::Round($d.TotalSize/1GB).ToString() + 'GB'`;
  }

  // --- Process check ---

  fleetProcessCheck(folder: string, sessionId?: string, processName?: string): string {
    if (processName === '') return "echo 'idle'";
    // Encoded so the folder/session literals never pass through the member's
    // exec shell (cmd.exe, PowerShell 5.1/7) -- shell-agnostic as a string.
    return wrapPowerShellEncoded(fleetProcessCheckPs(folder, sessionId, processName ?? 'claude').join('\n'));
  }

  // --- Generic agent CLI ---

  agentCommand(provider: ProviderAdapter, args: string): string {
    return `${CLI_PATH}${provider.cliCommand(args)}`;
  }

  agentVersion(provider: ProviderAdapter): string {
    return `${CLI_PATH}${provider.versionCommand()}`;
  }

  installAgent(provider: ProviderAdapter): string {
    return provider.installCommand('windows');
  }

  updateAgent(provider: ProviderAdapter): string {
    return `${CLI_PATH}${provider.updateCommand()}`;
  }

  buildAgentPromptCommand(provider: ProviderAdapter, opts: PromptOptions): string {
    const { folder, promptFile, sessionId, resuming, unattended, model, maxTurns, inv, agentName, fork } = opts;
    const escapedFolder = escapeWindowsArg(folder);
    // The same condition as the resume branch below.
    const forking = !!(fork && provider.supportsFork?.());
    let instruction = taskInstruction(`${promptFile} in the current directory`, !forking && !!(sessionId && resuming && provider.supportsResume()));
    if (inv) {
      instruction = `[${inv}] ${instruction}`;
    }
    // Some providers activate a subagent via @<name> prepended to the prompt on
    // EVERY dispatch (provider.agentNameFlag() returns the '@'-prefixed form).
    // Claude and AGY instead activate a subagent via --agent <name> flag.
    const nameFlag = agentName ? provider.agentNameFlag(agentName) : '';
    if (nameFlag.startsWith('@')) {
      instruction = `${nameFlag}${instruction}`;
    }
    // Providers with no way to start a session as an agent (Codex) load the
    // role file from the instruction instead.
    if (agentName && !nameFlag && provider.roleInstruction) {
      instruction = `${provider.roleInstruction(agentName)} ${instruction}`;
    }

    // Setup: working directory + PATH so the CLI executable is resolvable
    // GOMAXPROCS default (only when the member has none) for bd/dolt the agent
    // runs -- see go-concurrency.ts.
    const setupCmd = `Set-Location "${escapedFolder}"; ${GO_MAXPROCS_DEFAULT_PWSH}${CLI_PATH}`;

    // Executable extracted from provider (e.g. "claude" from "claude <args>")
    const filePath = provider.cliCommand('').trim();

    // Build argument list (everything that follows the executable)
    let argList = `${provider.headlessInvocation(instruction)} ${provider.jsonOutputFlag()}`;
    // Providers whose CLI ignores the process cwd need the workspace named
    // explicitly (AGY: --add-dir). Set-Location alone leaves them with no
    // workspace at all, which on AGY means every tool call is auto-denied in
    // headless mode. Providers without the hook are unchanged.
    const wsFlag = provider.workspaceDirFlag?.(escapedFolder);
    if (wsFlag) argList = `${wsFlag} ${argList}`;
    // Providers with a project binding (AGY: --project <id>) get it on every
    // dispatch; projectFlag throws for a missing id. Others are unchanged.
    if (provider.projectFlag) argList = `${provider.projectFlag(opts.projectId)} ${argList}`;
    if (nameFlag && !nameFlag.startsWith('@')) {
      argList = `${nameFlag} ${argList}`;
    }
    if (provider.supportsMaxTurns()) {
      argList += ` --max-turns ${maxTurns ?? 50}`;
    }
    // apra-fleet-lmtg.2: fork mode seeds a NEW session from an existing one's
    // transcript and must not also carry an ordinary resume/session-id flag
    // (mutually exclusive intents), so it takes priority over the plain
    // resume branch below. Absent a fork descriptor (or a non-fork-capable
    // provider), behavior is unchanged.
    if (fork && provider.supportsFork?.()) {
      const ff = provider.forkFlag?.(fork.sourceSessionId, fork.newSessionId);
      if (ff) argList += ` ${ff}`;
    } else if (sessionId && provider.supportsResume()) {
      const rf = provider.resumeFlag(sessionId, resuming);
      if (rf) argList += ` ${rf}`;
    }
    // Delegate unattended-mode flag resolution entirely to the provider --
    // each provider's own auto/dangerous fallback and warning semantics (e.g.
    // AGY has no true auto and uses its baseline --mode accept-edits (with a warning); OpenCode has
    // no true dangerous and falls back to --auto) must not be re-derived here,
    // or this path silently diverges from the POSIX buildPromptCommand() path.
    const permFlag = provider.resolvePermissionFlag(unattended, model);
    if (permFlag) argList += ` ${permFlag}`;
    if (model) {
      argList += ` ${provider.modelFlag(escapeWindowsArg(model))}`;
    }
    if (opts.settingsPath && provider.launchSettingsFlag) {
      argList += ` ${provider.launchSettingsFlag(opts.settingsPath, false)}`;
    }
    if (opts.deniedTools?.length && provider.deniedToolsFlag) {
      argList += ` ${provider.deniedToolsFlag(opts.deniedTools)}`;
    }
    // Per-session member MCP config, quoted by the provider for PowerShell.
    // Appended LAST: Claude's --mcp-config is variadic.
    if (opts.mcpConfigPath && provider.mcpConfigFlag) {
      argList += ` ${provider.mcpConfigFlag(opts.mcpConfigPath, false)}`;
    }

    return provider.wrapWindowsPrompt(setupCmd, filePath, argList, sessionId, model, opts.tier);
  }

  // --- Filesystem ---

  mkdir(folder: string): string {
    return `New-Item -Path "${escapeWindowsArg(folder)}" -ItemType Directory -Force | Out-Null`;
  }

  readTextFile(destPath: string): string {
    return `Get-Content -Path "${escapeWindowsArg(destPath)}" -Raw`;
  }

  writeTextFile(destPath: string, content: string): string {
    const psScript = `$d='${escapePowerShellArgInner(content)}'; $p="${escapeWindowsArg(destPath)}"; New-Item -Path (Split-Path -Path $p -Parent) -ItemType Directory -Force | Out-Null; Set-Content -Path $p -Value $d -NoNewline`;
    return wrapPowerShellEncoded(psScript);
  }

  readRemoteJson(destPath: string): string {
    const escapedPath = escapeWindowsArg(destPath);
    return `if (Test-Path "${escapedPath}") { Get-Content -Path "${escapedPath}" -Raw } else { echo '{}' }`;
  }

  deepMergeJson(destPath: string, newObj: Record<string, unknown>): string {
    const escapedPath = escapeWindowsArg(destPath);
    const newJson = escapePowerShellArgInner(JSON.stringify(newObj));

    const psScript = `
$p = '${escapedPath}';
$new = '${newJson}' | ConvertFrom-Json;
$current = $null;
if (Test-Path $p) {
  try { $current = Get-Content -Path $p -Raw | ConvertFrom-Json -ErrorAction Stop } catch {}
}
$merged = @{};
if ($current) {
  $current.psobject.properties | ForEach-Object { $merged[$_.Name] = $_.Value }
}
function ConvertTo-HashtableDeep($obj) {
    if ($obj -is [System.Management.Automation.PSCustomObject]) {
        $h = @{};
        $obj.psobject.properties | ForEach-Object { $h[$_.Name] = $_.Value };
        return $h;
    }
    return $obj;
}
function Merge-Objects($target, $source) {
    $source.psobject.properties | ForEach-Object {
        $key = $_.Name;
        $value = $_.Value;
        if ($target.Contains($key) -and $target[$key] -is [System.Management.Automation.PSCustomObject] -and $value -is [System.Management.Automation.PSCustomObject]) {
            $target[$key] = ConvertTo-HashtableDeep $target[$key];
            Merge-Objects $target[$key] $value;
        } else {
            $target[$key] = $value;
        }
    }
}
Merge-Objects $merged $new;
New-Item -Path (Split-Path -Path $p -Parent) -ItemType Directory -Force | Out-Null;
$merged | ConvertTo-Json -Depth 99 | Set-Content -Path $p -NoNewline;
    `.trim().replace(/\\r\\n/g, ' ');

    return wrapPowerShellEncoded(psScript);
  }

  // --- Auth ---

  credentialFileCheck(destPath: string): string {
    return `if (Test-Path "${escapeWindowsArg(destPath)}") { echo "found" } else { echo "missing" }`;
  }

  credentialFileWrite(content: string, destPath: string): string {
    const psScript = `$d='${escapePowerShellArgInner(content)}'; $p="${escapeWindowsArg(destPath)}"; New-Item -Path (Split-Path -Path $p -Parent) -ItemType Directory -Force | Out-Null; Set-Content -Path $p -Value $d -NoNewline`;
    return wrapPowerShellEncoded(psScript);
  }

  credentialFileInstall(stagedPath: string, destPath: string): string {
    // Move-Item keeps the staged file's ACL (created under the user profile).
    const psScript = `$s='${escapePowerShellArgInner(stagedPath)}'; $p="${escapeWindowsArg(destPath)}"; New-Item -Path (Split-Path -Path $p -Parent) -ItemType Directory -Force | Out-Null; Move-Item -LiteralPath $s -Destination $p -Force`;
    return wrapPowerShellEncoded(psScript);
  }

  credentialFileRemove(destPath: string): string {
    return `Remove-Item "${escapeWindowsArg(destPath)}" -Force -ErrorAction SilentlyContinue`;
  }

  credentialFileMoveAside(destPath: string, suffix: string): string {
    if (!/^[A-Za-z0-9._-]+$/.test(suffix)) throw new Error('Invalid backup suffix: ' + suffix);
    const p = escapeWindowsArg(destPath);
    return `if (Test-Path "${p}") { Move-Item -Path "${p}" -Destination "${p}${suffix}" -Force; echo "moved" }`;
  }

  apiKeyCheck(envVarName?: string): string {
    const varName = envVarName ?? 'ANTHROPIC_API_KEY';
    if (!/^[A-Z_][A-Z0-9_]*$/i.test(varName)) throw new Error('Invalid env var name: ' + varName);
    return `if ($env:${varName}) { $env:${varName}.Substring(0,10) } else { echo "" }`;
  }

  // base64 so the file is parsed, never executed (no quoting exposure).
  persistEnvFileContent(name: string, value: string): string {
    if (!/^[A-Z_][A-Z0-9_]*$/i.test(name)) throw new Error('Invalid env var name: ' + name);
    return Buffer.from(value, 'utf-8').toString('base64');
  }

  persistEnvFromFile(name: string, filePath: string): string {
    if (!/^[A-Z_][A-Z0-9_]*$/i.test(name)) throw new Error('Invalid env var name: ' + name);
    const q = `'${escapePowerShellArgInner(filePath)}'`;
    return `$f = ${q}; try { $v = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(([IO.File]::ReadAllText($f)).Trim())); [Environment]::SetEnvironmentVariable('${name}', $v, 'User') } catch { [Console]::Error.WriteLine('apra-fleet: could not apply the staged env file'); exit 1 } finally { Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue }`;
  }

  // A User env var carries no marker: `opts.all` changes nothing here, the
  // caller decides from its own delivery record whether to unset at all.
  unsetEnv(name: string, _opts?: UnsetEnvOptions): string[] {
    if (!/^[A-Z_][A-Z0-9_]*$/i.test(name)) throw new Error('Invalid env var name: ' + name);
    return [`[Environment]::SetEnvironmentVariable('${name}', $null, 'User')`];
  }

  // --- Git credential helper ---

  gitSignInValueProblem(value: string): string | null {
    return signInValueProblem(value, true);
  }

  gitCredentialHelperWrite(host: string, username: string, token: string, label?: string, _scopeUrl?: string, memberId?: string): string {
    ({ host, username, token } = checkedSignIn({ host, username, token }, true));
    const line = (name: string, value: string) => `'echo ${name}=${escapePowerShellArgInner(escapeBatchMetachars(value))}'`;
    // Per member AND label, registered nowhere in git config: git finds it
    // through gitCredentialEnvPrefix() at dispatch time.
    const credFileName = gitCredentialHelperStem(label, memberId);
    return [
      `$script = ('@echo off','setlocal DisableDelayedExpansion','echo protocol=https',${line('host', host)},${line('username', username)},${line('password', token)}) -join [Environment]::NewLine`,
      `$gcFile = "$env:USERPROFILE\\${credFileName}.bat"; $gcTmp = "$gcFile.tmp"; $gcs = $null`,
      // The user by SID: the bare name is no account on a cloud-joined PC or in a service.
      `$gcUser = $env:USERNAME; try { $gcUser = '*' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value } catch {}`,
      `function Protect-GcFile($f) { try { icacls $f /inheritance:r /grant:r "\${gcUser}:F" 2>&1 | Out-Null; $LASTEXITCODE -eq 0 } catch { $false } }`,
      // Restricted while it is empty, then filled through the open handle, then
      // put in place of the old file in one step. git can hold that one for a
      // moment, so this is tried for two seconds. Replace() keeps the
      // permissions of the old file: it is restricted (again) first. Where no
      // temp file can be put in place, the file itself is written.
      `$gcOwn = $true; $gcFilling = $false; $gcDone = $false`,
      `try { [IO.File]::Delete($gcTmp)`,
      `$gcs = [IO.File]::Open($gcTmp, 'CreateNew', 'Write', 'ReadWrite, Delete')`,
      `$gcOwn = Protect-GcFile $gcTmp`,
      `$gcFilling = $true; $gcb = [Text.Encoding]::Default.GetBytes($script); $gcs.Write($gcb, 0, $gcb.Length); $gcs.Flush(); $gcs.Dispose(); $gcs = $null; $gcFilling = $false`,
      `for ($n = 1; ; $n++) { try { if ([IO.File]::Exists($gcFile)) { if (-not (Protect-GcFile $gcFile)) { $gcOwn = $false }; [IO.File]::Replace($gcTmp, $gcFile, [NullString]::Value) } else { [IO.File]::Move($gcTmp, $gcFile) }; $gcDone = $true; break } catch { if ($n -ge 20) { throw }; Start-Sleep -Milliseconds 100 } } } `
        + `catch { if ($gcs) { try { $gcs.Dispose() } catch {} }; try { [IO.File]::Delete($gcTmp) } catch {}; `
        + `if (-not $gcFilling) { try { if (-not (Test-Path -LiteralPath $gcFile)) { New-Item -ItemType File -Path $gcFile -ErrorAction Stop | Out-Null }; $gcOwn = Protect-GcFile $gcFile; Set-Content -LiteralPath $gcFile -Value $script -NoNewline -ErrorAction Stop; $gcDone = $true } catch {} } }`,
      // Last, by the flag: whatever went wrong before, only a written file is a success.
      `if (-not $gcDone) { try { [Console]::Error.WriteLine('${GIT_HELPER_NOT_WRITTEN}') } catch { cmd /c 'echo ${GIT_HELPER_NOT_WRITTEN} 1>&2' }; exit 1 }`,
      // A failed icacls is no failed command.
      `$global:LASTEXITCODE = 0; if (-not $gcOwn) { Write-Output '${GIT_HELPER_UNRESTRICTED}' }`,
    ].join('; ');
  }

  gitCredentialHelperRemoveLegacyFile(): string {
    // File only -- deliberately no `git config --unset-all`.
    return `Remove-Item -LiteralPath "$env:USERPROFILE\\.fleet-git-credential.bat" -Force -ErrorAction SilentlyContinue`;
  }

  gitCredentialHelperRead(label?: string, memberId?: string): { command: string; path: string } {
    // The label and member id land in a PowerShell double-quoted string AND a
    // filename, so gitCredentialHelperStem refuses anything outside a safe
    // slug alphabet rather than escaping it.
    const credPath = `$env:USERPROFILE\\${gitCredentialHelperStem(label, memberId)}.bat`;
    // `&` is PowerShell's call operator: without it a quoted path is echoed as
    // a string literal rather than executed.
    return { command: `& "${credPath}"`, path: credPath };
  }

  gitCredentialHelperRemove(_host: string, label?: string, _scopeUrl?: string, memberId?: string): string {
    const file = `$env:USERPROFILE\\${gitCredentialHelperStem(label, memberId)}.bat`;
    // Two commands: the exit code is that of the file itself, as for one that is not there.
    return `Remove-Item -LiteralPath "${file}.tmp" -Force -ErrorAction SilentlyContinue; Remove-Item -LiteralPath "${file}" -Force -ErrorAction SilentlyContinue`;
  }

  gitCredentialHelperDigest(label: string | undefined, memberId: string): string {
    return `$f = "$env:USERPROFILE\\${gitCredentialHelperStem(label, memberId)}.bat"; if (Test-Path -LiteralPath $f) { `
      + `$p = [string](& $f | Where-Object { $_ -like 'password=*' } | Select-Object -First 1); if ($p.Length -le 9) { [Console]::Error.WriteLine('${GIT_HELPER_NO_PASSWORD}'); exit 1 }; $p = $p.Substring(9); `
      + `$h = [Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($p)); `
      + `Write-Output ('${GIT_HELPER_SHA256}' + ([BitConverter]::ToString($h) -replace '-', '').ToLower()) } else { Write-Output '${GIT_HELPER_GONE}' }`;
  }

  gitCredentialHelperCheck(label: string | undefined, memberId: string): string {
    const file = `$env:USERPROFILE\\${gitCredentialHelperStem(label, memberId)}.bat`;
    return `if ((Test-Path -LiteralPath "${file}") -or (Test-Path -LiteralPath "${file}.tmp")) { Write-Output '${GIT_HELPER_THERE}' } else { Write-Output '${GIT_HELPER_GONE}' }`;
  }

  gitCredentialHelperRemoveLegacyGlobal(host: string, label?: string, scopeUrl?: string): string {
    const stem = gitCredentialHelperStem(label);
    // Single-quoted PowerShell literal: ' doubles.
    const key = `credential.${scopeUrl ?? `https://${host}`}.helper`.replace(/'/g, "''");
    // Remove ONLY fleet's own value -- the legacy release stored the .bat path
    // in forward-slash form -- then the empty reset entry when no non-empty
    // value is left; any other value stays. Values are counted, never echoed.
    // Always ends with exit code 0 and one FLEET_LEGACY_HELPER line.
    return `Remove-Item -LiteralPath "$env:USERPROFILE\\${stem}.bat" -Force -ErrorAction SilentlyContinue; `
      + powershellLegacyHelperUnset(key, `($env:USERPROFILE -replace '\\\\','/') + '/${stem}.bat'`);
  }

  gitCredentialEnvPrefix(helpers: GitCredentialHelperRegistration[], memberId: string, resetScopes?: string[]): string {
    const groups = groupGitCredentialHelpers(helpers, memberId);
    const resets = gitResetParamWords(resetScopes);
    if (groups.length === 0) {
      return resets.length === 0 ? '' : `$env:GIT_CONFIG_PARAMETERS = "${resets.join(' ')}"; `;
    }
    // GIT_CONFIG_PARAMETERS (not GIT_CONFIG_COUNT/KEY/VALUE): PowerShell and
    // .NET DELETE a variable assigned an empty string, so the empty value that
    // resets git's inherited helper list cannot be an env var of its own --
    // inside GIT_CONFIG_PARAMETERS it is just the text after '='. $fleetGitH is
    // $env:USERPROFILE in git's forward-slash form, single-quote-escaped twice
    // (see gitHelperParamWord) so an apostrophe or a space in it works. Scopes
    // and file names are validated to a charset needing no escaping inside a
    // PowerShell double-quoted string.
    const words: string[] = [...resets];
    for (const g of groups) {
      words.push(`'credential.${g.scopeUrl}.helper='`);
      for (const stem of g.stems) words.push(gitHelperParamWord(g.scopeUrl, '$($fleetGitH)', `${stem}.bat`));
    }
    return `$fleetGitH = (($env:USERPROFILE -replace '\\\\','/') -replace "'","'\\''") -replace "'","'\\''"; `
      + `$env:GIT_CONFIG_PARAMETERS = "${words.join(' ')}"; `;
  }

  ghAuthLogin(token: string, hostname = 'github.com'): string {
    const escapedToken = escapePowerShellArgInner(escapeWindowsArg(token));
    const escapedHostname = escapePowerShellArgInner(escapeWindowsArg(hostname));
    // gh CLI has its own credential store, entirely separate from the git
    // credential helper written above -- gh never reads that file.
    // `gh auth login --with-token` is gh's own non-interactive enrollment
    // path. Best-effort: if `gh` isn't installed, no-op rather than fail the
    // whole VCS auth deployment over an optional CLI.
    return `if (Get-Command gh -ErrorAction SilentlyContinue) { '${escapedToken}' | gh auth login --hostname '${escapedHostname}' --with-token } else { Write-Warning 'gh CLI not installed -- skipped gh auth login' }`;
  }

  // --- SSH key deployment ---

  deploySSHPublicKey(publicKeyLine: string): string[] {
    const escaped = escapePowerShellArgInner(publicKeyLine);
    return [
      // Deploy to user's authorized_keys (force UTF-8 no BOM — OpenSSH requires it)
      'New-Item -Path "$env:USERPROFILE\\.ssh" -ItemType Directory -Force | Out-Null',
      `[System.IO.File]::AppendAllText("$env:USERPROFILE\\.ssh\\authorized_keys", '${escaped}' + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))`,
      '$akFile = "$env:USERPROFILE\\.ssh\\authorized_keys"; $u = $env:USERNAME; icacls $akFile /inheritance:r /grant:r "${u}:F"',
      // Windows OpenSSH ignores ~/.ssh/authorized_keys for admin users —
      // sshd_config: Match Group administrators → AuthorizedKeysFile __PROGRAMDATA__/ssh/administrators_authorized_keys
      // Only attempt if user is in Administrators group (non-admins can't write to ProgramData\ssh).
      `$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator); if ($isAdmin) { $adminKeys = "$env:ProgramData\\ssh\\administrators_authorized_keys"; if (!(Test-Path $adminKeys)) { New-Item -Path $adminKeys -ItemType File -Force | Out-Null }; [System.IO.File]::AppendAllText($adminKeys, '${escaped}' + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false)); icacls $adminKeys /inheritance:r /grant:r "SYSTEM:F" /grant:r "Administrators:F" }`,
    ];
  }

  removeSSHPublicKey(keyMatch: string, memberHome: string): string {
    assertAuthorizedKeyMatch(keyMatch);
    const key = escapePowerShellArgInner(keyMatch);
    const akFile = escapePowerShellArgInner(`${memberHome.replace(/[\\/]+$/, '')}\\.ssh\\authorized_keys`);
    // String.Contains is a literal match (no regex). The file is rewritten in
    // place (UTF-8, no BOM, as deploy writes it), so the ACL deploy set stays.
    // The admin probe and administrators_authorized_keys path mirror
    // deploySSHPublicKey exactly.
    return wrapPowerShellEncoded(
      `$k = '${key}'; `
      + `$files = @('${akFile}'); `
      + `$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator); `
      + `if ($isAdmin) { $files += "$env:ProgramData\\ssh\\administrators_authorized_keys" }; `
      + `foreach ($f in $files) { if (Test-Path -LiteralPath $f) { `
      + `$lines = [System.IO.File]::ReadAllLines($f); `
      + `$keep = [string[]]@($lines | Where-Object { -not $_.Contains($k) }); `
      + `if ($keep.Count -ne $lines.Count) { [System.IO.File]::WriteAllLines($f, $keep, [System.Text.UTF8Encoding]::new($false)) } `
      + `} }`,
    );
  }

  // --- Local exec ---

  cleanExec(command: string): { command: string; env?: Record<string, string>; shell?: string } {
    // An ABSOLUTE shell path: LocalStrategy spawns this with cwd = the member
    // work folder, where a bare 'powershell.exe' would be searched first.
    return { command, env: this.getCleanEnv(), shell: windowsExecutable('powershell.exe') };
  }

  // --- Shell ---

  wrapInWorkFolder(folder: string, command: string): string {
    return `Set-Location "${escapeWindowsArg(folder)}"; ${GO_MAXPROCS_DEFAULT_PWSH}$env:Path = "$env:Path;${FLEET_BIN_PATH_WINDOWS}"; ${command}`;
  }

  wrapPidCapture(command: string): string {
    return `Write-Output "FLEET_PID:$pid"; ${command}`;
  }

  // --- Git ---

  gitCurrentBranch(folder: string): string {
    return `try { git -C "${escapeWindowsArg(folder)}" branch --show-current 2>$null } catch {}`;
  }

  gitRemoteOrigin(folder: string): string {
    const f = escapeWindowsArg(folder);
    return `try { $u = git -C "${f}" remote get-url origin 2>$null; if (-not $u) { $u = git -C "${f}" config --get remote.origin.url 2>$null }; if ($u) { Write-Output $u } } catch {}`;
  }

  gitLsRemoteNonInteractive(url: string): string {
    const u = escapePowerShellArgInner(url);
    return [
      `$env:GIT_TERMINAL_PROMPT = '0'`,
      `$env:GCM_INTERACTIVE = 'never'`,
      `git ls-remote '${u}' HEAD`,
      `if ($LASTEXITCODE -eq 0) { Write-Output '${GIT_LS_REMOTE_OK_MARKER}' } else { exit $LASTEXITCODE }`,
    ].join('; ');
  }

  httpGetStatusWithBearer(url: string, token: string): string {
    const u = escapePowerShellArgInner(url);
    const t = escapePowerShellArgInner(token);
    // Invoke-WebRequest runs in-process, so the token is on no child process
    // argv (it is still on the powershell.exe command line that runs this
    // script, see os-commands.ts). A non-2xx answer throws; its status is read off the
    // exception's response. No response at all prints a non-numeric marker.
    return [
      `$ProgressPreference = 'SilentlyContinue'`,
      `try { $r = Invoke-WebRequest -UseBasicParsing -Method Get -Uri '${u}' -Headers @{ Authorization = 'Bearer ${t}' }; Write-Output ([int]$r.StatusCode) } catch { $resp = $_.Exception.Response; if ($resp) { Write-Output ([int]$resp.StatusCode) } else { Write-Output 'FLEET_HTTP_NO_RESPONSE' } }`,
    ].join('; ');
  }

  // --- Process management ---

  // apra-fleet-lqdz.9: PowerShell-encoded so it runs the same from any member
  // shell -- see windowsTreeKillScript.
  killPid(pid: number): string {
    return wrapPowerShellEncoded(windowsTreeKillScript(pid));
  }

  // --- GPU activity ---

  gpuProcessCheck(): string {
    // Windows fleet members don't use nvidia-smi — signal not available (exit 1).
    return 'exit 1';
  }

  gpuUtilization(): string {
    return 'Write-Output "0"';
  }

  // --- Resource output parsing ---

  parseMemory(stdout: string): string {
    return stdout.trim().substring(0, 200);
  }

  parseDisk(stdout: string): string {
    return stdout.trim().substring(0, 200);
  }

  // --- Agent provisioning ---

  hashFilesRecursive(dir: string): string {
    const winDir = escapePowerShellArgInner(dir.replace(/\//g, '\\'));
    // Hash via .NET's SHA256 directly rather than the Get-FileHash cmdlet:
    // on a host where PSModulePath lists a PowerShell-7 Microsoft.PowerShell.Utility
    // module ahead of the Windows PowerShell 5.1 one (common on windows-latest
    // images, and on dev boxes with both editions installed), 5.1's cmdlet
    // auto-loader resolves the name to the incompatible pwsh module manifest
    // and never finds Get-FileHash, failing with "term not recognized" even
    // though $HOME/the target files are fine. Module-qualifying the call
    // (Microsoft.PowerShell.Utility\Get-FileHash) does not help -- module
    // *name* resolution still prefers the PSModulePath-earlier pwsh module.
    // [System.Security.Cryptography.SHA256] is a BCL type available
    // identically in both editions, so it sidesteps the module lookup
    // entirely.
    const psScript = `$b = Join-Path $HOME '${winDir}'; if (Test-Path $b) { Get-ChildItem -Path $b -Recurse -File | ForEach-Object { $sha = [System.Security.Cryptography.SHA256]::Create(); try { $bytes = $sha.ComputeHash([System.IO.File]::ReadAllBytes($_.FullName)) } finally { $sha.Dispose() }; $h = ([System.BitConverter]::ToString($bytes)).Replace('-', '').ToLower(); $r = $_.FullName.Substring($b.Length + 1).Replace('\\', '/'); "$h  ./$r" } }`;
    return wrapPowerShellEncoded(psScript);
  }
}