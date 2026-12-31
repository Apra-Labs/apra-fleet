import type { Agent } from '../types.js';
import { getAgentOS, getAgentShell } from '../utils/agent-helpers.js';

/**
 * Largest command (in UTF-8 bytes) a Git Bash member receives inline as the
 * bash `-c <command>` argument. Above it the command travels as DATA instead
 * of as one huge command-line element:
 *
 * - Local Git Bash member (LocalStrategy, src/services/strategy.ts): a single
 *   large argv element is corrupted between Node's spawn() and the MSYS
 *   runtime's argv reconstruction somewhere around 8.1-8.4KB (a PowerShell
 *   -EncodedCommand payload then fails with "not properly encoded", exit
 *   127), and past ~29KB spawn() throws ENAMETOOLONG. The command goes into
 *   an owner-only temp file that bash sources (writeLocalCommandFile).
 * - Remote Git Bash member (ssh.ts execCommand): Windows OpenSSH launches the
 *   Git Bash DefaultShell with the exec request as one command-line element,
 *   so the same MSYS argv reconstruction applies -- a ~10.6KB command arrived
 *   truncated ("unexpected EOF while looking for matching quote"). The remote
 *   root cause is reasoned from the local evidence above, not reproduced on a
 *   remote member. The exec request carries only GITBASH_STDIN_EVAL_COMMAND
 *   and the full command is written to the SSH channel's stdin, so nothing
 *   (including resolved secrets) is ever written to remote disk.
 *
 * 4KB leaves a wide margin under the empirical limit.
 */
export const GITBASH_INLINE_COMMAND_MAX_BYTES = 4096;

/**
 * The short exec request that makes the remote bash run a command delivered
 * on its stdin. `$(cat)` reads the WHOLE payload to EOF before any of it runs
 * (so a command inside it that reads stdin cannot swallow the rest of the
 * script -- the `bash -s` pitfall), and leaves stdin at EOF for the commands
 * it runs (claude -p relies on that). `eval` runs it in the SAME bash process
 * that sshd started, so the FLEET_PID marker the payload prints still names
 * the process tree killRemoteTree/killPid must reach. `. /dev/stdin` and
 * `. /proc/self/fd/0` were rejected: under Git for Windows bash neither
 * resolves when stdin is a Windows pipe ("No such file or directory").
 */
export const GITBASH_STDIN_EVAL_COMMAND = 'eval "$(cat)"';

export interface RemoteExecDelivery {
  /** The string sent as the SSH exec request. */
  wire: string;
  /** When set, written to the channel stdin (then stdin is ended). */
  stdinPayload?: Buffer;
}

/**
 * Decide how a remote command travels over the SSH exec channel. A Windows
 * Git Bash member whose final (fully wrapped) command exceeds
 * GITBASH_INLINE_COMMAND_MAX_BYTES gets GITBASH_STDIN_EVAL_COMMAND as the
 * exec request and the command as stdin data; every other member and every
 * command at or under the limit is sent unchanged with nothing on stdin.
 */
export function remoteExecDelivery(agent: Agent, command: string): RemoteExecDelivery {
  if (
    getAgentOS(agent) === 'windows' &&
    getAgentShell(agent) === 'gitbash' &&
    Buffer.byteLength(command, 'utf8') > GITBASH_INLINE_COMMAND_MAX_BYTES
  ) {
    return { wire: GITBASH_STDIN_EVAL_COMMAND, stdinPayload: Buffer.from(command, 'utf8') };
  }
  return { wire: command };
}
