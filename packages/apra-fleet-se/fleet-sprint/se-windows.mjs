// se-windows.mjs -- PowerShell member-bound command primitives for a Windows
// member with no Git-for-Windows bash shell recorded.
//
// Deliberately NOT a subclass of SePosixCommands: what this member's shell
// receives is PowerShell text, so essentially nothing on the POSIX surface is
// reusable. (The Git-for-Windows implementation is the opposite case -- it
// receives bash text and therefore does extend the POSIX base.)
//
// Like its sibling, this file imports nothing from apra-fleet core and needs
// no build step. The PowerShell envelope below is a deliberate MIRROR of
// core's src/os/windows.ts wrapPowerShellEncoded(), not a reuse of it: this
// package cannot import core.

import { assertSafeRelativePath, assertSafeExcludePattern, assertSafeFileLine, FILE_PROBE_PRESENT, FILE_PROBE_ABSENT, SePosixCommands, isEmbeddableHome, posixSingleQuote, assertByteRange } from './se-posix.mjs';

/**
 * PowerShell command primitives for a Windows member.
 */
export class SeWindowsCommands {
  /** Stable identifier for logging/tests. */
  get shell() {
    return 'powershell';
  }

  /**
   * The deployed git-credential helper is a .bat on a PowerShell Windows
   * member (core's windows gitCredentialHelperWrite writes
   * "$env:USERPROFILE\.fleet-git-credential-<label>.bat").
   */
  get credentialHelperSuffix() {
    return '.bat';
  }

  /**
   * Wrap a PowerShell script into the envelope this package dispatches to a
   * Windows member.
   *
   * Every part of this shape is load-bearing:
   *  - `$ErrorActionPreference = 'Stop'` + try/catch makes a NON-TERMINATING
   *    PowerShell failure surface as a non-zero exit instead of a false
   *    success;
   *  - `-EncodedCommand` (base64 UTF-16LE) removes every quoting question
   *    about which shell the transport hands the string to -- it is valid to
   *    launch from PowerShell or from cmd.exe;
   *  - the `$LASTEXITCODE` check before the trailing `exit 0` preserves a
   *    NATIVE command's exit code (e.g. the credential-helper .bat invoked
   *    below) that the trailing `exit 0` would otherwise mask -- without it a
   *    broken helper reports success with no `password=` line.
   *
   * Byte-identical to the string runner.js builds today.
   * @param {string} script
   * @returns {string}
   */
  wrapForMember(script) {
    const guarded = `$ErrorActionPreference = 'Stop'; try { ${script}; if ($LASTEXITCODE -ne $null -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; exit 0 } catch { Write-Error $_; exit 1 }`;
    return `powershell -EncodedCommand ${Buffer.from(guarded, 'utf16le').toString('base64')}`;
  }

  /**
   * A git command carrying a `<ref>:<path>` argument. Identity: PowerShell
   * hands arguments to git.exe unconverted.
   * @param {string} gitCommand
   * @returns {string}
   */
  gitRefPathCommand(gitCommand) {
    return String(gitCommand);
  }

  /**
   * A path under the MEMBER's home directory, expanded ON THE MEMBER.
   * `$env:USERPROFILE` rather than a JavaScript-resolved home path is
   * deliberate and is the one shell expansion this layer permits: core's
   * Windows credential write used exactly this token, so an independently
   * probed home could point somewhere the file was never written.
   * @param {string} relative
   * @returns {string}
   */
  homePath(relative) {
    const rel = String(relative).replace(/^[\\/]+/, '').replace(/\//g, '\\');
    return `$env:USERPROFILE\\${rel}`;
  }

  /**
   * Invoke an executable with PowerShell's call operator, so PowerShell
   * EXECUTES it instead of echoing the quoted path back as a string (which
   * exits 0 and looks like success).
   *
   * Pass `path` UNQUOTED: this adds the double quotes itself (the POSIX
   * implementation deliberately adds none -- see its quoting contract).
   * @param {string} path unquoted
   * @param {string} [args]
   * @returns {string}
   */
  invoke(path, args = '') {
    const suffix = String(args || '').trim();
    return suffix ? `& "${path}" ${suffix}` : `& "${path}"`;
  }

  /**
   * @param {string} label
   * @param {string} [memberId] - set only for a member-scoped helper
   * @returns {string}
   */
  credentialHelperPath(label, memberId) {
    // A member-scoped helper (member_detail vcsCredentials[].memberScoped) is
    // the member's own file `.fleet-git-credential-<label>.<member id>`; without
    // a member id this is the shared per-OS-user file older releases wrote.
    if (memberId !== undefined && memberId !== null && memberId !== '') {
      if (!/^[A-Za-z0-9_-]+$/.test(String(memberId))) {
        throw new Error(`Refusing to build a credential helper path for unsafe member id '${memberId}' (allowed: letters, digits, '_', '-').`);
      }
      return this.homePath(`.fleet-git-credential-${label}.${memberId}${this.credentialHelperSuffix}`);
    }
    return this.homePath(`.fleet-git-credential-${label}${this.credentialHelperSuffix}`);
  }

  /**
   * Unlike the POSIX branch (kept unvalidated for byte-identical
   * back-compat), the label here is interpolated into a PowerShell
   * double-quoted string and a filename, so shell metacharacters are refused
   * outright.
   * @param {string} label
   * @returns {{ command: string, descriptor: string }}
   */
  readCredentialHelper(label, memberId) {
    if (!/^[A-Za-z0-9._-]+$/.test(String(label))) {
      throw new Error(`Refusing to build a Windows credential-read command for unsafe VCS credential label '${label}' (allowed: letters, digits, '.', '_', '-').`);
    }
    const descriptor = this.credentialHelperPath(label, memberId);
    return { command: this.wrapForMember(this.invoke(descriptor)), descriptor };
  }

  /**
   * PowerShell twin of SePosixCommands.readCredentialHelperUsername: runs the
   * helper and passes ONLY its `username=` line through, member-side, so the
   * `password=` (token) line never leaves the member.
   * @param {string} label
   * @returns {{ command: string, descriptor: string }}
   */
  readCredentialHelperUsername(label, memberId) {
    if (!/^[A-Za-z0-9._-]+$/.test(String(label))) {
      throw new Error(`Refusing to build a credential username-read command for unsafe VCS credential label '${label}' (allowed: letters, digits, '.', '_', '-').`);
    }
    const descriptor = this.credentialHelperPath(label, memberId);
    return { command: this.wrapForMember(`${this.invoke(descriptor)} | Where-Object { $_ -like 'username=*' }`), descriptor };
  }

  /**
   * Escape a SQL string so it survives as ONE double-quoted argument in
   * PowerShell. A backtick is PowerShell's escape character: a literal
   * backtick is a doubled backtick, a literal quote is `` `" ``, and a
   * literal `$` is `` `$ `` (otherwise PowerShell expands it as a variable).
   * Byte-identical to dolt-settle.mjs's escapeSqlForShell('win32', sql).
   * @param {string} sql
   * @returns {string}
   */
  escapeSqlArg(sql) {
    const bq = String.fromCharCode(96);
    return String(sql)
      .split(bq).join(bq + bq)
      .replace(/\$/g, `${bq}$`)
      .replace(/"/g, `${bq}"`);
  }

  /**
   * PowerShell twin of SePosixCommands.ensureGitExcluded: idempotently add
   * `entry` as a line of the exclude file git itself resolves
   * (`git rev-parse --git-path info/exclude`, run in the work folder), creating
   * its directory if missing; silent exit-0 no-op outside a git repo or with
   * no git on PATH.
   *
   * Shape notes (all load-bearing):
   *  - the git call sits in its own try/catch because wrapForMember sets
   *    $ErrorActionPreference = 'Stop', under which Windows PowerShell 5.1
   *    turns a redirected native stderr line ("fatal: not a git repository")
   *    into a terminating error;
   *  - $global:LASTEXITCODE is reset at the end so the envelope's native
   *    exit-code check does not turn git's non-repo exit 128 into a failure;
   *  - the line is written with an explicit LF ([char]10) and -NoNewline,
   *    not Add-Content's platform CRLF, and no backtick escape is used
   *    anywhere -- the only variables are script-local ones this string
   *    assigns; nothing reads the member's environment ($env:, ~/).
   * Callers: member-call.mjs runRemote (args-file cleanup);
   * beads-identity-check.mjs member beads set-up (new untracked beads paths
   * are excluded so the target work tree stays clean).
   * @param {string} entry validated
   * @returns {string}
   */
  ensureGitExcluded(entry) {
    const e = assertSafeExcludePattern(entry, 'git-exclude entry');
    const script = [
      `$excl = $null`,
      `try { $out = @(git rev-parse --git-path info/exclude 2>$null); if ($LASTEXITCODE -eq 0 -and $out.Count -gt 0) { $excl = [string]$out[0] } } catch { $excl = $null }`,
      `if ($excl) { `
        + `$dir = Split-Path -Parent $excl; `
        + `if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }; `
        + `$raw = ''; if (Test-Path -LiteralPath $excl) { $raw = [string](Get-Content -LiteralPath $excl -Raw) }; `
        + `if (@($raw -split '\\r?\\n') -notcontains '${e}') { `
        + `$lf = [string][char]10; $prefix = ''; if ($raw.Length -gt 0 -and -not $raw.EndsWith($lf)) { $prefix = $lf }; `
        + `Add-Content -LiteralPath $excl -NoNewline -Value ($prefix + '${e}' + $lf) } }`,
      `$global:LASTEXITCODE = 0`,
    ].join('; ');
    return this.wrapForMember(script);
  }

  /**
   * Delete a work-folder-relative file, never erroring when it is absent.
   * Caller: member-call.mjs runRemote (engine-side args-file delete).
   * @param {string} relPath validated
   * @returns {string}
   */
  removeFile(relPath) {
    const p = assertSafeRelativePath(relPath, 'file path');
    return this.wrapForMember(`if (Test-Path -LiteralPath '${p}') { Remove-Item -LiteralPath '${p}' -Force }`);
  }

  /**
   * PowerShell twin of SePosixCommands.fileExistsProbe: prints exactly
   * FILE_PROBE_PRESENT or FILE_PROBE_ABSENT, literal path only, no member
   * environment reads. Read-only.
   * Caller: member-provisioning.mjs permission-config preflight.
   * @param {string} relPath validated
   * @returns {string}
   */
  fileExistsProbe(relPath) {
    const p = assertSafeRelativePath(relPath, 'file path');
    return this.wrapForMember(`if (Test-Path -LiteralPath '${p}') { Write-Output '${FILE_PROBE_PRESENT}' } else { Write-Output '${FILE_PROBE_ABSENT}' }`);
  }

  /**
   * PowerShell twin of SePosixCommands.gitLsRemoteProbe: sets
   * GIT_TERMINAL_PROMPT=0 and GCM_INTERACTIVE=never in this one-shot
   * process's environment (the envelope is a fresh powershell, so nothing
   * persists), then `git ls-remote origin HEAD` with no credential.helper
   * override. The envelope's $LASTEXITCODE check surfaces git's exit code.
   * @returns {string}
   */
  gitLsRemoteProbe() {
    return this.wrapForMember("$env:GIT_TERMINAL_PROMPT='0'; $env:GCM_INTERACTIVE='never'; git ls-remote origin HEAD");
  }

  /**
   * PowerShell twin of SePosixCommands.memberHomeProbe: prints
   * %USERPROFILE% with no trailing newline.
   * @returns {string}
   */
  memberHomeProbe() {
    return this.wrapForMember('[Console]::Out.Write($env:USERPROFILE)');
  }

  /**
   * A PowerShell member's home for a git helper path: a drive path or UNC
   * share, in git's forward-slash form (as core's gitCredentialEnvPrefix
   * registers it).
   * @param {string} home
   * @returns {string}
   */
  gitHelperHome(home) {
    const h = String(home ?? '').replace(/[\r\n]+$/, '');
    if (!/^([A-Za-z]:[\\/]|\\\\)/.test(h) || !isEmbeddableHome(h)) {
      throw new Error(`Refusing to build a labelled git probe for unusable member home '${h}' (expected a Windows drive or UNC path with no '$', backtick, double quote or control character).`);
    }
    return h.replace(/\\/g, '/').replace(/\/+$/, '');
  }

  /**
   * @param {string} label
   * @param {string} [memberId]
   * @returns {string}
   */
  credentialHelperFileName(label, memberId) {
    return SePosixCommands.prototype.credentialHelperFileName.call(this, label, memberId);
  }

  /**
   * PowerShell twin of SePosixCommands.gitLsRemoteLabelledProbe: the helper
   * list is reset and only the labelled helper is named, prompting is off.
   * The environment is set with Set-Item/Remove-Item on the Env: drive (the
   * envelope is a fresh powershell, so nothing persists), so the script reads
   * no variable; every argument is a PowerShell single-quoted literal.
   * @param {string} label
   * @param {string} [memberId]
   * @param {string} home
   * @returns {{ command: string, descriptor: string }}
   */
  gitLsRemoteLabelledProbe(label, memberId, home) {
    const descriptor = `${this.gitHelperHome(home)}/${this.credentialHelperFileName(label, memberId)}`;
    const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;
    const helperArg = psq(`credential.helper=!${posixSingleQuote(descriptor)}`);
    const script = "Set-Item -Path Env:GIT_TERMINAL_PROMPT -Value '0'; Set-Item -Path Env:GCM_INTERACTIVE -Value 'never'; "
      + 'Remove-Item -Path Env:GIT_ASKPASS, Env:SSH_ASKPASS -ErrorAction SilentlyContinue; '
      + `git -c 'credential.helper=' -c 'core.askPass=' -c ${helperArg} ls-remote origin HEAD`;
    return { command: this.wrapForMember(script), descriptor };
  }

  /**
   * PowerShell twin of SePosixCommands.ensureFile: create the file (and its
   * parent directory) when absent; an existing file is never truncated.
   * Only literal paths, no member environment reads.
   * Caller: beads-identity-check.mjs member beads set-up.
   * @param {string} relPath validated
   * @returns {string}
   */
  ensureFile(relPath) {
    const p = assertSafeRelativePath(relPath, 'file path');
    const slash = p.lastIndexOf('/');
    const dir = slash > 0 ? p.slice(0, slash) : '';
    const parts = [];
    if (dir) parts.push(`if (-not (Test-Path -LiteralPath '${dir}')) { New-Item -ItemType Directory -Force -Path '${dir}' | Out-Null }`);
    parts.push(`if (-not (Test-Path -LiteralPath '${p}')) { New-Item -ItemType File -Path '${p}' | Out-Null }`);
    return this.wrapForMember(parts.join('; '));
  }

  /**
   * PowerShell twin of SePosixCommands.ensureLine: make `line` a whole line
   * of the file (created with its parent directory when absent), appended
   * with an explicit LF and -NoNewline like ensureGitExcluded; nothing else
   * in the file is touched. Only script-local variables, no environment reads.
   * Caller: beads-identity-check.mjs member beads set-up.
   * @param {string} relPath validated
   * @param {string} line validated
   * @returns {string}
   */
  ensureLine(relPath, line) {
    const p = assertSafeRelativePath(relPath, 'file path');
    const l = assertSafeFileLine(line);
    const slash = p.lastIndexOf('/');
    const dir = slash > 0 ? p.slice(0, slash) : '';
    const parts = [];
    if (dir) parts.push(`if (-not (Test-Path -LiteralPath '${dir}')) { New-Item -ItemType Directory -Force -Path '${dir}' | Out-Null }`);
    parts.push(
      `$raw = ''; if (Test-Path -LiteralPath '${p}') { $raw = [string](Get-Content -LiteralPath '${p}' -Raw) }; `
      + `if (@($raw -split '\\r?\\n') -notcontains '${l}') { `
      + `$lf = [string][char]10; $prefix = ''; if ($raw.Length -gt 0 -and -not $raw.EndsWith($lf)) { $prefix = $lf }; `
      + `Add-Content -LiteralPath '${p}' -NoNewline -Value ($prefix + '${l}' + $lf) }`,
    );
    return this.wrapForMember(parts.join('; '));
  }

  /**
   * This member's OWN shell already IS PowerShell, so a script destined for
   * it needs no envelope at all -- returning it unchanged is what keeps
   * every non-gitbash Windows member's dispatched script byte-identical to
   * today (apra-fleet-7dir.21). Contrast with SeWindowsGitbashCommands'
   * override, which DOES need to wrap the same script for a bash shell to
   * invoke it.
   * @param {string} script
   * @returns {string}
   */
  wrapPowerShellScript(script) {
    return String(script);
  }

  /**
   * PowerShell twin of SePosixCommands.listDirectory: entry names one per
   * line, hidden entries included. Literal path only. Read-only.
   * @param {string} relPath validated
   * @returns {string}
   */
  listDirectory(relPath) {
    const p = assertSafeRelativePath(relPath, 'directory path');
    return this.wrapForMember(`Get-ChildItem -LiteralPath '${p}' -Force -Name`);
  }

  /**
   * PowerShell twin of SePosixCommands.renamePath: throws (exit 1, nothing
   * changed) when the source is missing or the destination exists.
   * @param {string} fromRel validated
   * @param {string} toRel validated
   * @returns {string}
   */
  renamePath(fromRel, toRel) {
    const from = assertSafeRelativePath(fromRel, 'rename source');
    const to = assertSafeRelativePath(toRel, 'rename destination');
    return this.wrapForMember(
      `if (-not (Test-Path -LiteralPath '${from}')) { throw 'rename source is missing: ${from}' }; `
      + `if (Test-Path -LiteralPath '${to}') { throw 'rename destination already exists: ${to}' }; `
      + `Move-Item -LiteralPath '${from}' -Destination '${to}'`,
    );
  }

  /**
   * PowerShell twin of SePosixCommands.copyFileIfPresent.
   * @param {string} fromRel validated
   * @param {string} toRel validated
   * @returns {string}
   */
  copyFileIfPresent(fromRel, toRel) {
    const from = assertSafeRelativePath(fromRel, 'copy source');
    const to = assertSafeRelativePath(toRel, 'copy destination');
    return this.wrapForMember(`if (Test-Path -LiteralPath '${from}') { Copy-Item -LiteralPath '${from}' -Destination '${to}' -Force }`);
  }

  /**
   * PowerShell twin of SePosixCommands.readFile.
   * @param {string} relPath validated
   * @returns {string}
   */
  readFile(relPath) {
    const p = assertSafeRelativePath(relPath, 'file path');
    return this.wrapForMember(`Get-Content -LiteralPath '${p}' -Raw`);
  }

  /**
   * PowerShell twin of SePosixCommands.fileSize.
   * @param {string} relPath validated
   * @returns {string}
   */
  fileSize(relPath) {
    const p = assertSafeRelativePath(relPath, 'file path');
    return this.wrapForMember(`(Get-Item -LiteralPath '${p}' -Force).Length`);
  }

  /**
   * PowerShell twin of SePosixCommands.readFilePart (Windows PowerShell 5.1
   * and later). .NET resolves relative paths against the process directory,
   * not the PowerShell location, so the path is resolved first.
   * @param {string} relPath validated
   * @param {number} offset non-negative integer
   * @param {number} length positive integer
   * @returns {string}
   */
  readFilePart(relPath, offset, length) {
    const p = assertSafeRelativePath(relPath, 'file path');
    assertByteRange(offset, length);
    return this.wrapForMember(
      `$stream = [System.IO.File]::OpenRead((Resolve-Path -LiteralPath '${p}').ProviderPath); `
      + `try { $stream.Position = ${offset}; $buf = New-Object byte[] ${length}; $n = 0; `
      + `while ($n -lt ${length}) { $got = $stream.Read($buf, $n, ${length} - $n); if ($got -le 0) { break }; $n += $got }; `
      + `[Console]::Out.Write([Convert]::ToBase64String($buf, 0, $n)) } finally { $stream.Dispose() }`,
    );
  }

  /**
   * PowerShell twin of SePosixCommands.removeDirectory. A directory goes
   * through `rd /s /q` on its `\\?\` form: a bd clone holds dolt's
   * git-remote-cache paths that pass MAX_PATH (260) once the clone sits
   * under a longer name (e.g. a flatten-recovery discard), and Windows
   * PowerShell 5.1's Remove-Item fails on those. A file (bd's
   * `.gate.lock`) uses Remove-Item. Throws when the path is still there.
   * @param {string} relPath validated
   * @returns {string}
   */
  removeDirectory(relPath) {
    const p = assertSafeRelativePath(relPath, 'directory path');
    if (p === '.' || p.split('/').every((s) => s === '.' || s === '')) {
      throw new Error(`Refusing to build a member command that removes the work folder itself ('${relPath}').`);
    }
    return this.wrapForMember(
      `if (Test-Path -LiteralPath '${p}') { `
      + `if (Test-Path -LiteralPath '${p}' -PathType Container) { `
      + `$full = (Resolve-Path -LiteralPath '${p}').ProviderPath; `
      + `if ($full.StartsWith('\\\\')) { $long = '\\\\?\\UNC\\' + $full.Substring(2) } else { $long = '\\\\?\\' + $full }; `
      + `cmd /d /c rd /s /q "$long" `
      + `} else { Remove-Item -LiteralPath '${p}' -Force }; `
      + `if (Test-Path -LiteralPath '${p}') { throw 'could not remove: ${p}' }; `
      + `$global:LASTEXITCODE = 0 }`,
    );
  }
}

export default SeWindowsCommands;
