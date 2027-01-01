// se-os-commands.mjs -- the one place fleet-sprint and the supervisor ask
// "what does a command string look like for THIS member?".
//
// Same package as its callers, imported directly: no REST hop, no IPC, no
// build step, and no dependency on apra-fleet core (which ships as a compiled
// binary, while these files ship as open user-copyable source).
//
// ---------------------------------------------------------------------------
// WHY THESE PRIMITIVES AND NO OTHERS
//
// The set is derived from the member-bound strings this package actually
// builds today, not from a general model of a shell:
//
//   wrapForMember          runner.js's local PowerShell envelope builder (the
//                          only ad-hoc PowerShell builder in the runner) and
//                          its git-credential call site.
//   readCredentialHelper   runner.js buildCredentialReadCommand(os, label) --
//                          the runner's only OS-branched member-bound command.
//   credentialHelperPath   the readable descriptor that same function returns
//                          for its error messages.
//   homePath               dolt-settle.mjs's member-side dolt path
//                          ("$env:USERPROFILE\.apra-fleet\bin\dolt.exe" vs
//                          "$HOME/.apra-fleet/bin/dolt").
//   invoke                 dolt-settle.mjs's invokeBinary(): PowerShell needs
//                          the call operator, POSIX must not have it.
//   escapeSqlArg           dolt-settle.mjs's escapeSqlForShell(): quotes a SQL
//                          string as one double-quoted shell argument. Added
//                          (apra-fleet-7dir.20) as a narrow exception to the
//                          "no argument quoting" exclusion below, because its
//                          call site picked dialect off a bare `platform ===
//                          'win32'` flag -- wrong for a Windows member whose
//                          registered shell is gitbash, which needs bash
//                          escaping, not PowerShell's. Unlike the excluded
//                          GitHub-provider quoting, this call site is
//                          genuinely shell-shaped (its two dialects differ
//                          because bash and PowerShell disagree about `,
//                          $ and \\ inside double quotes) and has exactly the
//                          shape every other primitive in this module has:
//                          one member-bound string, two dialects, resolved
//                          through getSeCommands. General argument quoting
//                          otherwise stays out for the reasons below.
//   wrapPowerShellScript   dolt-settle.mjs's installPinnedDolt/
//                          killProcessAtPath/spawnEphemeralServer (Sections
//                          3/4): whole PowerShell SCRIPTS with no safe bash
//                          equivalent worth inventing (Invoke-WebRequest/
//                          Expand-Archive install, Get-Process/Stop-Process
//                          kill, Invoke-CimMethod Win32_Process spawn --
//                          the last one's own header records that
//                          Start-Process/schtasks were verified live to die
//                          with the SSH session, so the script body itself
//                          is not something to casually replace). Added
//                          (apra-fleet-7dir.21) because a Windows member
//                          whose registered shell is gitbash still HAS a
//                          PowerShell interpreter available -- per the repo
//                          CLAUDE.md rule ("Wrap PowerShell commands
//                          explicitly... rather than assuming the member's
//                          shell"), the fix is to keep the live-verified
//                          PowerShell script bodies unchanged and invoke
//                          them FROM bash via `-EncodedCommand`, not to
//                          rewrite them in bash. SeWindowsCommands returns
//                          the script unchanged (its own shell already IS
//                          PowerShell); SeWindowsGitbashCommands wraps it as
//                          a bash-invocable `powershell -EncodedCommand
//                          <base64 utf16le>` string; SePosixCommands throws
//                          (a true POSIX member has no PowerShell to hand
//                          the script to at all).
//   ensureGitExcluded      member-call.mjs runRemote's args-file cleanup,
//                          beads-identity-check.mjs member beads set-up and
//                          phases/harvest.mjs (the never-committed
//                          docs/sprint-analysis-*.md; the only glob entry):
//                          idempotently lists the args dir (.apra-call/) or
//                          a new untracked beads path in
//                          the member repo's git exclude file (resolved via
//                          `git rev-parse --git-path info/exclude`, so repo
//                          subdirs and linked worktrees work), silent exit-0
//                          no-op outside a git repo.
//   removeFile             member-call.mjs runRemote's engine-side args-file
//                          delete (force, never errors when absent).
//   fileExistsProbe        member-provisioning.mjs permission-config
//                          preflight: prints 'present'/'absent' for a
//                          work-folder-relative file, exit 0 either way.
//   ensureFile             beads-identity-check.mjs member beads set-up:
//                          creates a file (and parent dir) only when absent,
//                          never truncating an existing one.
//   ensureLine             beads-identity-check.mjs member beads set-up:
//                          idempotently makes a line a whole line of a file.
//                          All of these validate their work-folder-relative
//                          path against a strict charset and THROW on
//                          anything else (assertSafeRelativePath /
//                          assertSafeFileLine in se-posix.mjs); gitbash
//                          inherits the POSIX strings.
//   listDirectory / renamePath / copyFileIfPresent / readFile /
//   fileSize / readFilePart /
//   removeDirectory        beads-flatten-recovery.mjs: finds a recovery
//                          backup of .beads, moves .beads aside and back
//                          (renamePath refuses a missing source or an
//                          existing destination), carries the beads config
//                          files over, reads `bd export` files in bounded
//                          byte ranges (base64) and drops a
//                          discarded fresh clone by its generated name.
//                          Same path validation as the primitives above.
//   memberHomeProbe        vcs-auth.mjs VCS preflight: prints the member home
//                          in the form git uses for a helper path (POSIX
//                          $HOME, gitbash `cygpath -m`, PowerShell
//                          USERPROFILE), so the probe below is built with a
//                          JavaScript-resolved absolute path.
//   gitLsRemoteLabelledProbe vcs-auth.mjs VCS preflight git channel: a
//                          non-interactive `git ls-remote origin HEAD` with
//                          the helper list reset and ONLY the fleet-labelled
//                          helper file named (member-scoped or legacy), so a
//                          host credential manager cannot answer for a dead
//                          fleet helper. No shell expansion in the string.
//   gitRefPathCommand      runner.js bible reads (`git show <ref>:<path>`):
//                          gitbash prefixes MSYS_NO_PATHCONV=1 so MSYS does
//                          not rewrite the argument; identity elsewhere.
//
// Deliberately NOT included, so this stays an interface rather than a
// catalogue:
//   - argument quoting and the curl/curl.exe binary choice: their only call
//     site is the GitHub VCS provider, and provider-specific logic belongs
//     behind the provider descriptor hooks, never in a shared module.
//   - work-folder wrapping and PID capture: apra-fleet core's execute_command
//     applies both server-side. No file in this package builds either -- the
//     runner only MENTIONS them in comments describing what core does. A
//     primitive here would have no caller.
//   - credential file WRITE: core's provision_vcs_auth owns the write side;
//     this package only ever reads the deployed helper back.
//
// The supervisor was audited too: its only shell text is a local
// process-inspection call on the supervisor's OWN host (wmic / Get-CimInstance
// / ps, chosen from process.platform), never a member-bound command string, so
// it needs nothing of its own from this module.
// ---------------------------------------------------------------------------

import { SePosixCommands } from './se-posix.mjs';
import { SeWindowsCommands } from './se-windows.mjs';
import { SeWindowsGitbashCommands } from './se-windows-gitbash.mjs';

export { SePosixCommands } from './se-posix.mjs';
export { SeWindowsCommands } from './se-windows.mjs';
export { SeWindowsGitbashCommands } from './se-windows-gitbash.mjs';
export { FILE_PROBE_PRESENT, FILE_PROBE_ABSENT } from './se-posix.mjs';

const posix = new SePosixCommands();
const windowsPowerShell = new SeWindowsCommands();
const windowsGitbash = new SeWindowsGitbashCommands();

/** Normalize whatever a caller has to hand into { os, shell }. */
function normalizeTarget(target) {
  if (typeof target === 'string') return { os: target.trim().toLowerCase(), shell: '' };
  const os = String((target && target.os) || '').trim().toLowerCase();
  const shell = String((target && target.shell) || '').trim().toLowerCase();
  return { os, shell };
}

/**
 * Resolve the command primitives for a member.
 *
 * Accepts either a member record shape ({ os, shell } -- exactly the two
 * fields member_detail exposes) or a bare OS string, so existing callers that
 * only know the OS can adopt this without first widening their resolver.
 *
 * A member whose OS cannot be determined resolves to POSIX: that is the
 * historical behaviour of every string this module replaces, and keeping it
 * means an unresolvable member degrades exactly as it does today rather than
 * silently switching dialect.
 *
 * @param {{ os?: string, shell?: string }|string} target
 * @returns {SePosixCommands|SeWindowsCommands}
 */
export function getSeCommands(target) {
  const { os, shell } = normalizeTarget(target);
  if (os === 'windows' || os === 'win32') {
    if (shell === 'gitbash') return windowsGitbash;
    // A Windows member with no recorded shell (or any shell other than
    // gitbash) is a PowerShell member: that is what every Windows member was
    // assumed to be before shells were recorded, so it must stay
    // byte-identical.
    return windowsPowerShell;
  }
  return posix;
}

export default getSeCommands;
