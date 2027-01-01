import { spawn, exec, execSync, execFileSync } from 'node:child_process';
import { windowsExecutable } from '../os/windows-executable.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { v4 as uuid } from 'uuid';
import type { Agent, SSHExecResult, TransferResult } from '../types.js';
import { createPidMarkerFilter } from './fleet-pid-marker.js';
import { getOsCommands } from '../os/index.js';
import { getAgentOS, getAgentShell, clearStoredPidIf } from '../utils/agent-helpers.js';
import { escapeDoubleQuoted, escapeShellArg, escapeWindowsArg } from '../utils/shell-escape.js';
import { logWarn } from '../utils/log-helpers.js';
import { wrapPowerShellEncoded } from '../os/windows.js';
import { gitBashTreeKill } from '../os/windows-gitbash.js';
import { completesOnProcessExit, exitDrainMs } from './exit-drain.js';
import { parseKillSurvivors, trackTreeKill } from '../utils/tree-kill-tracker.js';
import { trackLocalProcessGroup, releaseLocalProcessGroup } from '../utils/local-process-groups.js';
import { GITBASH_INLINE_COMMAND_MAX_BYTES } from './gitbash-command-delivery.js';


const MAX_OUTPUT_BYTES = 10 * 1024 * 1024; // 10 MB
import { execCommand as sshExecCommand, testConnection as sshTestConnection, closeConnection as sshCloseConnection } from './ssh.js';
import { uploadFiles, downloadFiles } from './file-transfer.js';
import { writeSecretFileInHome, removeSecretFile as sftpRemoveSecretFile } from './sftp.js';
import { RelayStrategy } from './relay-strategy.js';

/** Build the wrapped `powershell -EncodedCommand ...` string RemoteStrategy.
 *  deleteFiles sends on a Windows agent -- extracted as a pure, exported
 *  function (apra-fleet-ot2z.15.6) so the paired live-PowerShell test
 *  (apra-fleet-ot2z.15.5) can execute the REAL script this module sends
 *  instead of hand-copying its shape, which would let the two drift apart
 *  silently. Same escapeWindowsArg quoting, same Set-Location then
 *  Remove-Item with -Force -ErrorAction SilentlyContinue, same
 *  wrapPowerShellEncoded wrapping as the pre-refactor inline version. */
export function buildWindowsDeleteFilesScript(folder: string, relativePaths: string[]): string {
  const files = relativePaths.map(p => `"${escapeWindowsArg(p)}"`).join(', ');
  const psScript = `Set-Location "${escapeWindowsArg(folder)}"; Remove-Item ${files} -Force -ErrorAction SilentlyContinue`;
  return wrapPowerShellEncoded(psScript);
}

/** Upper bound for the synchronous local tree-kill. It runs on the server's
 *  event loop, so an unbounded call (a slow/hung PowerShell profile, a stuck
 *  taskkill) would freeze every other request (GitHub #562). */
export const KILL_TREE_TIMEOUT_MS = 10_000;

/**
 * Synchronously kill a LOCAL process tree, bounded by KILL_TREE_TIMEOUT_MS.
 *
 * Synchronous on purpose: callers run it BEFORE child.kill() because taskkill
 * needs the wrapper's PID alive to recurse from it (an async exec loses that
 * race and leaves descendants running).
 *
 * On a Windows host taskkill.exe is invoked directly via execFileSync -- no
 * shell at all, so no PowerShell profile load and no cmd.exe/bash parsing of
 * the kill string (that parsing was the apra-fleet-7dir.4 gitbash bug; the
 * shell-free call sidesteps it for every Windows shell flavour). Elsewhere the
 * member's own killPid string runs through the shell cleanExec resolved.
 * Best-effort: errors, including the timeout, are swallowed.
 *
 * `msysTreeKillCommand` (Git Bash members on a Windows host only): taskkill /T
 * alone misses every process below an MSYS exec, because exec breaks the
 * Windows parent chain taskkill walks (root cause: gitBashTreeKill in
 * src/os/windows-gitbash.ts), and lets a waiting bash fork its next command
 * mid-kill. The command freezes and walks the MSYS /proc tree instead and runs
 * FIRST, through the member's own bash, while the tree is intact;
 * the direct taskkill.exe then runs exactly as for every other shell.
 */
export function killLocalProcessTree(pid: number, posixKillCommand: string, shell?: string, msysTreeKillCommand?: string): void {
  if (process.platform === 'win32' && msysTreeKillCommand && shell) {
    try {
      execFileSync(shell, ['-c', msysTreeKillCommand], {
        stdio: 'ignore', windowsHide: true, timeout: KILL_TREE_TIMEOUT_MS,
      });
    } catch { /* best-effort; the direct taskkill below still runs */ }
  }
  try {
    if (process.platform === 'win32') {
      execFileSync(windowsExecutable('taskkill.exe'), ['/F', '/T', '/PID', String(pid)], {
        stdio: 'ignore', windowsHide: true, timeout: KILL_TREE_TIMEOUT_MS,
      });
    } else {
      execSync(posixKillCommand, {
        stdio: 'ignore', windowsHide: true, timeout: KILL_TREE_TIMEOUT_MS, ...(shell ? { shell } : {}),
      });
    }
  } catch { /* best-effort; process may already be dead, or the kill timed out */ }
}

/**
 * Asynchronously run a POSIX member's killPid string on THIS (POSIX) host and
 * resolve with the pids it reported still alive (apra-fleet-lqdz.9).
 *
 * Async because the kill waits a grace period between TERM and KILL
 * (posixTreeKill) and must not hold the server's event loop for it. Safe to
 * run async: the caller does NOT kill the wrapper first, so the walk still
 * finds the tree from its root, and the dispatch runs in its own process
 * group (detached spawn), which the kill signals as a whole. Never rejects;
 * a failed or timed-out kill resolves with whatever survivors it printed.
 */
export function killLocalProcessTreeAsync(posixKillCommand: string, shell?: string): Promise<number[]> {
  return new Promise((resolve) => {
    try {
      exec(posixKillCommand, { windowsHide: true, timeout: KILL_TREE_TIMEOUT_MS, ...(shell ? { shell } : {}) }, (_err, stdout) => {
        resolve(parseKillSurvivors(typeof stdout === 'string' ? stdout : String(stdout ?? '')));
      });
    } catch {
      resolve([]);
    }
  });
}

/** Per-call options for execCommand. */
export interface ExecCommandOptions {
  /**
   * The command is an LLM dispatch (the execute_prompt agent CLI). On a local
   * POSIX host only such a command gets a process group of its own, tracked
   * so the server ends it on exit while the agent CLI still runs. Every other
   * command (execute_command, long_running launches, probes) spawns exactly
   * as before, so what it backgrounds survives the server as on main.
   */
  llmDispatch?: boolean;
}

export interface AgentStrategy {
  execCommand(command: string, timeoutMs?: number, maxTotalMs?: number, onPidCaptured?: (pid: number) => void, abortSignal?: AbortSignal, options?: ExecCommandOptions): Promise<SSHExecResult>;
  transferFiles(localPaths: string[], destinationPath?: string, abortSignal?: AbortSignal): Promise<TransferResult>;
  receiveFiles(remotePaths: string[], localDestination: string, abortSignal?: AbortSignal): Promise<TransferResult>;
  /** Delete files relative to the agent's workFolder. Best-effort -- errors are silently ignored. */
  deleteFiles(relativePaths: string[]): Promise<void>;
  /**
   * Write a secret-bearing file (owner-only) on the member WITHOUT any
   * command line carrying its content -- SFTP for remote members, fs for
   * local ones. `fileName` must not contain any part of the secret. Returns
   * the absolute path in the form the member's shell accepts. Strategies with
   * no such channel (relay) throw.
   */
  writeSecretFile(fileName: string, content: string): Promise<string>;
  /** Best-effort removal of a file written by writeSecretFile. */
  removeSecretFile(filePath: string): Promise<void>;
  /** passwordUnavailable: the SSH password's live secret failed, so no connection was tried. */
  testConnection(): Promise<{ ok: boolean; latencyMs: number; error?: string; passwordUnavailable?: boolean }>;
  close(): void;
}

class RemoteStrategy implements AgentStrategy {
  constructor(private agent: Agent) {}

  async execCommand(command: string, timeoutMs = 30000, maxTotalMs?: number, onPidCaptured?: (pid: number) => void, abortSignal?: AbortSignal): Promise<SSHExecResult> {
    return sshExecCommand(this.agent, command, timeoutMs, maxTotalMs, onPidCaptured, abortSignal);
  }

  async transferFiles(localPaths: string[], destinationPath?: string, abortSignal?: AbortSignal): Promise<TransferResult> {
    return uploadFiles(this.agent, localPaths, destinationPath, abortSignal);
  }

  async receiveFiles(remotePaths: string[], localDestination: string, abortSignal?: AbortSignal): Promise<TransferResult> {
    return downloadFiles(this.agent, remotePaths, localDestination, abortSignal);
  }

  async deleteFiles(relativePaths: string[]): Promise<void> {
    if (relativePaths.length === 0) return;
    const agentOs = getAgentOS(this.agent);
    const folder = this.agent.workFolder;
    try {
      // Confirmed shell-agnostic this pass (apra-fleet-7dir.5.2 audit): stays
      // on agentOs alone, deliberately NOT branching on isPosixShell. The
      // Windows branch is buildWindowsDeleteFilesScript, which is
      // wrapPowerShellEncoded-wrapped -- a single base64 `powershell
      // -EncodedCommand <blob>` string that is shell-agnostic AS A STRING, the
      // same reasoning execute-command.ts's long_running Windows launch and
      // monitor-task.ts's status/pid/log commands document -- so a gitbash
      // member's bash.exe exec shell runs it exactly as correctly as a
      // powershell5/pwsh7/unset member's default shell does; no re-tokenizing
      // risk exists here to fix. Deliberately did NOT reroute gitbash to the
      // POSIX `rm -f` branch below despite it being three lines away: that
      // branch does `cd "<folder>"` assuming a POSIX-formatted path, and
      // nothing here guarantees agent.workFolder for a Windows member is
      // stored in POSIX form (`/c/Users/...`) rather than native Windows form
      // (`C:\Users\...`) -- switching branches would trade a proven-safe path
      // for an unverified one. Keep this comment if a future survey asks the
      // same question again.
      if (agentOs === 'windows') {
        await this.execCommand(buildWindowsDeleteFilesScript(folder, relativePaths), 10000);
      } else {
        const files = relativePaths.map(p => `"${escapeDoubleQuoted(p)}"`).join(' ');
        await this.execCommand(`cd "${escapeDoubleQuoted(folder)}" && rm -f ${files}`, 10000);
      }
    } catch { /* ignore -- best-effort cleanup */ }
  }

  async writeSecretFile(fileName: string, content: string): Promise<string> {
    return writeSecretFileInHome(this.agent, fileName, content);
  }

  async removeSecretFile(filePath: string): Promise<void> {
    await sftpRemoveSecretFile(this.agent, filePath);
  }

  async testConnection(): Promise<{ ok: boolean; latencyMs: number; error?: string; passwordUnavailable?: boolean }> {
    return sshTestConnection(this.agent);
  }

  close(): void {
    sshCloseConnection(this.agent);
  }
}

/** Per-user 0700 directory for local members' staged secret files. Throws if
 *  an existing path is not a private directory owned by this user. */
export function privateSecretDir(base = os.tmpdir()): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  const dir = path.join(base, `apra-fleet-secrets-${uid ?? os.userInfo().username}`);
  try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (err: any) { if (err?.code !== 'EEXIST') throw err; }
  if (uid !== undefined) {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== uid || (st.mode & 0o077) !== 0) {
      throw new Error(`Refusing to stage a secret in ${dir}: not a private (0700) directory owned by this user`);
    }
  }
  return dir;
}

// Largest inline Git Bash command; local (temp file) and remote (SSH stdin)
// delivery above it are documented on the definition.
export { GITBASH_INLINE_COMMAND_MAX_BYTES };

/**
 * Write an oversized local Git Bash command to a fresh owner-only file
 * (0600, O_EXCL, random name) inside the per-user 0700 privateSecretDir --
 * the command may carry resolved {{secret.*}} values. Returns the path.
 */
export function writeLocalCommandFile(command: string, base?: string): string {
  const p = path.join(privateSecretDir(base), `fleet-cmd-${uuid()}.sh`);
  fs.writeFileSync(p, command, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
  return p;
}

/**
 * The short inline command that makes bash run a command file: `.` (source)
 * runs it in the SAME bash process, so child.pid stays the process running
 * the command (tree-kill and the FLEET_PID protocol are unchanged), and bash
 * reads the whole file before executing it. Git Bash wants forward slashes.
 */
export function gitBashSourceCommand(filePath: string): string {
  return `. ${escapeShellArg(filePath.replace(/\\/g, '/'))}`;
}

/**
 * Delete a command file written by writeLocalCommandFile. Retries once
 * shortly after a failure (on Windows a just-killed process tree can briefly
 * keep the file busy), and logs if it still cannot be removed rather than
 * silently leaving a file that may hold credentials.
 */
export function removeLocalCommandFile(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
    return;
  } catch { /* retried below */ }
  const retry = setTimeout(() => {
    try {
      fs.rmSync(filePath, { force: true });
    } catch (err: any) {
      logWarn('local_exec', `could not delete command file ${filePath}: ${err?.message ?? err}`);
    }
  }, 500);
  retry.unref();
}

class LocalStrategy implements AgentStrategy {
  constructor(private agent: Agent) {}

  async execCommand(command: string, timeoutMs = 30000, maxTotalMs?: number, onPidCaptured?: (pid: number) => void, abortSignal?: AbortSignal, options?: ExecCommandOptions): Promise<SSHExecResult> {
    // Set when an oversized Git Bash command is delivered through a temp
    // file; deleted in the finally below on every exit path (close, nonzero
    // exit, spawn error, timeouts, abort, a synchronous throw).
    let commandFile: string | undefined;
    try {
      return await this.execCommandInner(command, timeoutMs, maxTotalMs, onPidCaptured, abortSignal, (p) => { commandFile = p; }, options?.llmDispatch === true);
    } finally {
      if (commandFile) removeLocalCommandFile(commandFile);
    }
  }

  private async execCommandInner(command: string, timeoutMs: number, maxTotalMs: number | undefined, onPidCaptured: ((pid: number) => void) | undefined, abortSignal: AbortSignal | undefined, onCommandFile: (p: string) => void, llmDispatch = false): Promise<SSHExecResult> {
    // FLEET_PID marker value, once seen (the Git Bash tree kill roots at it).
    let capturedPid: number | undefined;
    const pidMarker = createPidMarkerFilter(command, (pid) => {
      capturedPid = pid;
      onPidCaptured?.(pid);
    });
    const result = await new Promise<SSHExecResult>((resolve, reject) => {
      const agentShell = getAgentShell(this.agent);
      const cmds = getOsCommands(getAgentOS(this.agent), agentShell);
      const { command: wrapped, env, shell } = cmds.cleanExec(command);
      // Git Bash member: a long command travels as data in a temp file, never
      // as one huge argv element (see GITBASH_INLINE_COMMAND_MAX_BYTES).
      // Every other member, and short Git Bash commands, spawn exactly as before.
      let spawnCommand = wrapped;
      if (agentShell === 'gitbash' && shell && Buffer.byteLength(wrapped, 'utf8') > GITBASH_INLINE_COMMAND_MAX_BYTES) {
        const file = writeLocalCommandFile(wrapped);
        onCommandFile(file);
        spawnCommand = gitBashSourceCommand(file);
      }
      // POSIX host, LLM dispatch only: the agent CLI gets a process group of
      // its own (detached -> setsid), so a timeout/stall/cancel kill can
      // signal the whole group -- including a descendant whose parent already
      // exited and that no parent-pid walk can find (apra-fleet-lqdz.9).
      // Every other command shares the fleet server's group exactly as on
      // main, so a long_running task or a service it starts is never tied to
      // the server's lifetime.
      const ownGroup = llmDispatch && process.platform !== 'win32';
      const child = spawn(spawnCommand, { shell: shell ?? true, cwd: this.agent.workFolder, env, windowsHide: true, ...(ownGroup ? { detached: true } : {}) });
      // A signal to the server's group no longer reaches this group, so the
      // server ends it itself when it exits -- only while this agent CLI is
      // still running (local-process-groups.ts).
      if (ownGroup) trackLocalProcessGroup(child.pid);
      if (ownGroup) child.once('exit', () => releaseLocalProcessGroup(child.pid));
      const agentId = this.agent.id;

      // child.kill() only signals the immediate spawned process (the shell
      // wrapper -- powershell.exe / sh). The actual provider CLI runs as a
      // CHILD of that shell, so killing just the shell can leave the CLI
      // (and anything it's mid-editing, e.g. a git rebase) running as an
      // orphan -- this was the root cause of the apra-fleet-kwx data-loss
      // incident. Always tree-kill via child.pid, which recurses to every
      // descendant (taskkill /T on Windows, kill -9 on the process itself
      // on POSIX where the shell typically execs into the real command).
      function killTree() {
        if (child.pid === undefined) return;
        // Synchronous and BEFORE the immediate child.kill() below: taskkill
        // needs the wrapper's PID to still be alive to recurse from it.
        // exec() (async) loses this race -- by the time its spawned cmd.exe
        // gets around to running taskkill, child.kill('SIGKILL') has often
        // already terminated the wrapper, and taskkill can't traverse from
        // an already-dead PID, silently leaving descendants running.
        // Git Bash: also walk the MSYS tree from the command's own root (the
        // FLEET_PID winpid, a live bash) and from child.pid -- see
        // killLocalProcessTree. child.pid may be the Git-for-Windows launcher,
        // which is not an MSYS process: the FLEET_PID root, or failing that
        // the kill's Windows query, finds the command's MSYS descendants.
        // Other shells pass nothing extra.
        const msysTreeKill = agentShell === 'gitbash'
          ? gitBashTreeKill(...[capturedPid, child.pid].filter((p): p is number => p !== undefined))
          : undefined;
        killLocalProcessTree(child.pid, cmds.killPid(child.pid), shell, msysTreeKill);
      }

      // Stop the command and its whole process tree. POSIX host (every local
      // command, LLM dispatch or not): the TERM -> grace -> KILL tree kill
      // runs async -- never blocking the server's event loop through its
      // grace period -- and takes the wrapper with it, so the wrapper is NOT killed first (its pid is the
      // root the kill walks from); the belt-and-suspenders SIGKILL follows the
      // kill. An LLM dispatch's survivors are tracked for the tool result. The call settles
      // (`onStopped`) only once the kill has finished (bounded by
      // KILL_TREE_TIMEOUT_MS), so a caller that retries after a timeout never
      // overlaps the old command; the child's own close/error while stopping
      // is ignored. Windows host: the synchronous taskkill, then SIGKILL, and
      // settle at once, exactly as before.
      let stopping = false;
      function stopChild(onStopped: () => void) {
        if (settled || stopping) return;
        if (process.platform !== 'win32' && child.pid !== undefined) {
          stopping = true;
          clearTimeout(inactivityTimer);
          if (maxTotalTimer) clearTimeout(maxTotalTimer);
          const outcome = killLocalProcessTreeAsync(cmds.killPid(child.pid), shell);
          if (ownGroup) trackTreeKill(agentId, outcome);
          void outcome.then(() => {
            if (child.exitCode === null && child.signalCode === null) {
              try { child.kill('SIGKILL'); } catch { /* best-effort */ }
            }
            releaseLocalProcessGroup(child.pid);
            settle(onStopped);
          });
          return;
        }
        killTree();
        child.kill('SIGKILL'); // belt-and-suspenders signal to the shell itself
        settle(onStopped);
      }

      let settled = false;
      let exitDrainTimer: ReturnType<typeof setTimeout> | undefined;
      function settle(fn: () => void) {
        if (settled) return;
        settled = true;
        clearTimeout(inactivityTimer);
        if (maxTotalTimer) clearTimeout(maxTotalTimer);
        if (exitDrainTimer) clearTimeout(exitDrainTimer);
        fn();
      }

      // Rolling inactivity timer -- resets on each stdout/stderr data event
      let inactivityTimer: ReturnType<typeof setTimeout>;
      function resetInactivityTimer() {
        clearTimeout(inactivityTimer);
        inactivityTimer = setTimeout(() => {
          stopChild(() => reject(new Error(`Command timed out after ${timeoutMs}ms of inactivity`)));
        }, timeoutMs);
        inactivityTimer.unref();
      }
      resetInactivityTimer();

      // Hard ceiling -- never reset regardless of activity
      let maxTotalTimer: ReturnType<typeof setTimeout> | undefined;
      if (maxTotalMs !== undefined) {
        maxTotalTimer = setTimeout(() => {
          // Output over the cap is on disk by then: named, so a caller can delete it.
          stopChild(() => reject(Object.assign(new Error(`Command exceeded max total time of ${maxTotalMs}ms`), { spillFile: stdoutSpillPath })));
        }, maxTotalMs);
        maxTotalTimer.unref();
      }

      let stdout = '';
      let stderr = '';
      let stdoutLen = 0;
      let stderrLen = 0;
      let stdoutSpillStream: fs.WriteStream | null = null;
      let stderrSpillStream: fs.WriteStream | null = null;
      let stdoutSpillPath: string | null = null;
      let stderrSpillPath: string | null = null;
      // StringDecoder buffers a trailing incomplete multi-byte UTF-8 sequence
      // across chunks instead of substituting U+FFFD for it -- a naive
      // per-chunk `.toString()` corrupts any multi-byte character that
      // happens to straddle a stream chunk boundary (apra-fleet-grq).
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');

      child.stdout?.on('data', (data: Buffer) => {
        resetInactivityTimer();
        const chunk = pidMarker.push(stdoutDecoder.write(data));
        stdoutLen += data.length;
        if (stdoutLen <= MAX_OUTPUT_BYTES) {
          stdout += chunk;
        } else {
          if (!stdoutSpillStream) {
            stdoutSpillPath = path.join(os.tmpdir(), `fleet-local-stdout-${uuid()}.txt`);
            stdoutSpillStream = fs.createWriteStream(stdoutSpillPath);
            stdoutSpillStream.write(stdout);
          }
          stdoutSpillStream.write(chunk);
        }
      });

      child.stderr?.on('data', (data: Buffer) => {
        resetInactivityTimer();
        stderrLen += data.length;
        if (stderrLen <= MAX_OUTPUT_BYTES) {
          stderr += stderrDecoder.write(data);
        } else {
          if (!stderrSpillStream) {
            stderrSpillPath = path.join(os.tmpdir(), `fleet-local-stderr-${uuid()}.txt`);
            stderrSpillStream = fs.createWriteStream(stderrSpillPath);
            stderrSpillStream.write(stderr);
          }
          stderrSpillStream.write(data);
        }
      });

      const finalize = (code: number | null) => {
        const stdoutTail = pidMarker.push(stdoutDecoder.end()) + pidMarker.flush();
        clearStoredPidIf(this.agent.id, capturedPid);
        const stderrTail = stderrDecoder.end();
        if (stdoutTail) {
          if (stdoutSpillStream) stdoutSpillStream.write(stdoutTail);
          else stdout += stdoutTail;
        }
        if (stderrTail) {
          if (stderrSpillStream) stderrSpillStream.write(stderrTail);
          else stderr += stderrTail;
        }
        if (stdoutSpillStream) stdoutSpillStream.end();
        if (stderrSpillStream) stderrSpillStream.end();
        if (stdoutSpillPath) {
          stdout = `[OUTPUT TRUNCATED -- full stdout saved to ${stdoutSpillPath}]\n${stdout}`;
        }
        if (stderrSpillPath) {
          stderr = `[OUTPUT TRUNCATED -- full stderr saved to ${stderrSpillPath}]\n${stderr}`;
        }
        if (stopping) return; // the stop settles once its kill has finished
        settle(() => resolve({ stdout, stderr, code: code ?? 0 }));
      };

      child.on('close', (code) => {
        if (ownGroup) releaseLocalProcessGroup(child.pid);
        finalize(code);
      });

      // apra-fleet-qe83.1.2 (READ SIDE of the fix; see src/services/exit-drain.ts
      // for the full rationale and the spawn-side half). `close` only fires once
      // EVERY holder of the child's stdio handles is gone -- on Windows a
      // grandchild that inherited them (sandbox server, orphaned find.exe) keeps
      // the pipe open long after the dispatched process itself exited, pinning the
      // dispatch for as long as the grandchild lives. `exit` fires on the process
      // exit itself, so on Windows we take that as completion, allow a short drain
      // window for output still buffered in the pipe, then settle. The grandchild
      // is deliberately NOT killed: the deploy phase's sandbox pair must outlive
      // the dispatch that started it. POSIX keeps the strictly-more-complete
      // `close` signal (the nohup path reaches EOF on its own).
      if (completesOnProcessExit(getAgentOS(this.agent))) {
        child.on('exit', (code) => {
          if (settled || exitDrainTimer) return;
          exitDrainTimer = setTimeout(() => {
            if (settled) return;
            // Invariant: settle the result before releasing the read ends.
            // finalize() must run first so any output already buffered in the
            // pipe (and captured by the data listeners above) is included in
            // the resolved result; destroying/unref-ing the handles below is
            // pure cleanup and must never race ahead of settling the promise.
            finalize(code);
            // Release OUR ends of the pipes so the still-open handles held by a
            // surviving grandchild do not keep this process's event loop and fds
            // alive. Destroying a read end cannot affect the grandchild.
            try { child.stdout?.destroy(); } catch { /* best-effort */ }
            try { child.stderr?.destroy(); } catch { /* best-effort */ }
            try { child.unref(); } catch { /* best-effort */ }
          }, exitDrainMs());
          // apra-fleet-qe83.6 (VERIFIED: this unref-ed timer can NOT be the
          // last live handle, so unref-ing it cannot strand the promise).
          // An unref-ed timer does not hold the event loop open, so if it were
          // ever the only live handle the process would exit before finalize()
          // ran and this promise would never settle. It never is:
          //   - drain actually needed (a grandchild still holds the inherited
          //     stdio): child.stdout/child.stderr are open, flowing read
          //     handles -- they are exactly why the drain exists -- and each is
          //     a ref-ed handle. Measured standalone (not under a test runner,
          //     whose own handles would mask this) with stdout redirected to a
          //     file so the probe process had NO ref-ed stdio of its own:
          //     getActiveResourcesInfo() at arm time = [PipeWrap, PipeWrap,
          //     ProcessWrap]; the promise settled at 2638 ms.
          //   - drain not needed (nothing inherited the pipes): the pipes have
          //     already EOF-ed, so 'close' is queued and finalize() runs
          //     without this timer. Measured the same way: arm-time resources =
          //     [ProcessWrap] (ref-ed until 'close'), settled at 599 ms, well
          //     inside the 2000 ms window -- i.e. via 'close', not the timer.
          // Caller paths enumerated by grepping every execCommand() call site
          // (src/tools/*, src/providers/claude.ts, src/services/* incl.
          // stall/*, orphan-recovery, preflight-check, relay-executor): all run
          // inside the long-lived MCP server, and the one CLI caller
          // (src/cli/watch.ts) holds a ref-ed setInterval for its watch loop --
          // so every caller has additional live handles anyway.
          // Residual risk: this rests on Node keeping child stdio read handles
          // ref-ed while flowing. If a future caller ever spawns with
          // stdio 'ignore'/'inherit' (no child.stdout/child.stderr objects) AND
          // the process exit races 'close', the drain callback could be skipped
          // -- the fix then is to re-ref for the window, not to widen it.
          exitDrainTimer.unref();
        });
      }

      child.on('error', (err) => {
        clearStoredPidIf(this.agent.id, capturedPid);
        if (stopping) return; // the stop settles once its kill has finished
        settle(() => reject(err));
      });

      child.stdin?.end();

      if (abortSignal) {
        const onAbort = () => {
          stopChild(() => reject(new Error('Command aborted by client')));
        };
        if (abortSignal.aborted) onAbort();
        else abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    });
    return result;
  }

  async transferFiles(localPaths: string[], destinationPath?: string, abortSignal?: AbortSignal): Promise<TransferResult> {
    const destBase = destinationPath
      ? path.resolve(this.agent.workFolder, destinationPath)
      : this.agent.workFolder;

    // Ensure destination exists
    fs.mkdirSync(destBase, { recursive: true });

    const success: string[] = [];
    const failed: { path: string; error: string }[] = [];

    for (const localPath of localPaths) {
      if (abortSignal?.aborted) throw new Error('Aborted by client');
      const fileName = path.basename(localPath);
      const destPath = path.join(destBase, fileName);
      try {
        fs.copyFileSync(localPath, destPath);
        success.push(fileName);
      } catch (err: any) {
        failed.push({ path: fileName, error: err.message });
      }
    }

    return { success, failed };
  }

  async receiveFiles(remotePaths: string[], localDestination: string, abortSignal?: AbortSignal): Promise<TransferResult> {
    fs.mkdirSync(localDestination, { recursive: true });

    const success: string[] = [];
    const failed: { path: string; error: string }[] = [];

    for (const remotePath of remotePaths) {
      if (abortSignal?.aborted) throw new Error('Aborted by client');
      const srcPath = path.resolve(this.agent.workFolder, remotePath);
      const fileName = path.basename(srcPath);
      const destPath = path.join(localDestination, fileName);
      try {
        fs.copyFileSync(srcPath, destPath);
        success.push(fileName);
      } catch (err: any) {
        failed.push({ path: fileName, error: err.message });
      }
    }

    return { success, failed };
  }

  async deleteFiles(relativePaths: string[]): Promise<void> {
    for (const rel of relativePaths) {
      try { fs.unlinkSync(path.resolve(this.agent.workFolder, rel)); } catch { /* ignore */ }
    }
  }

  async writeSecretFile(fileName: string, content: string): Promise<string> {
    if (!/^[A-Za-z0-9._-]+$/.test(fileName)) throw new Error(`Unsafe secret file name: ${fileName}`);
    // A private 0700 dir (verified: ours, not a symlink, no group/other bits),
    // so even a misconfigured shared TMPDIR without the sticky bit cannot let
    // another user swap the file between create and source. 'wx' =
    // O_CREAT|O_EXCL on top. Windows: %TEMP% is per-user.
    const p = path.join(privateSecretDir(), fileName);
    fs.writeFileSync(p, content, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
    // Git Bash on a Windows host wants forward slashes.
    return process.platform === 'win32' && getAgentShell(this.agent) === 'gitbash' ? p.replace(/\\/g, '/') : p;
  }

  async removeSecretFile(filePath: string): Promise<void> {
    try { fs.rmSync(filePath, { force: true }); } catch { /* best-effort */ }
  }

  async testConnection(): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    if (!fs.existsSync(this.agent.workFolder)) {
      return { ok: false, latencyMs: 0, error: `work_folder missing: ${this.agent.workFolder}` };
    }
    return { ok: true, latencyMs: 0 };
  }

  close(): void {
    // No-op for local agents
  }
}

export function getStrategy(agent: Agent): AgentStrategy {
  if (agent.agentType === 'local') {
    return new LocalStrategy(agent);
  }
  if (agent.agentType === 'relay') {
    return new RelayStrategy(agent);
  }
  return new RemoteStrategy(agent);
}
