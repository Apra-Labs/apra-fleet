import path from 'node:path';
import { z } from 'zod';
import { getStrategy } from '../services/strategy.js';
import { touchAgent } from '../utils/agent-helpers.js';
import { memberIdentifier, resolveMember } from '../utils/resolve-member.js';
import { markBusy } from '../services/member-busy.js';
import { ensureCloudReady } from '../services/cloud/lifecycle.js';
import { isContainedInWorkFolder, resolveRemotePath, toSftpPath } from '../utils/platform.js';
import { LogScope } from '../utils/log-helpers.js';
import type { Agent } from '../types.js';
import { transferFailure, type TransferFailure } from './transfer-failure.js';

export const receiveFilesSchema = z.object({
  ...memberIdentifier,
  remote_paths: z.array(z.string()).describe(
    'Paths on the member to download. Relative paths resolved from work_folder. ' +
    'Absolute paths must remain within work_folder — paths outside it are rejected. ' +
    'Always batch multiple files into a single call.'
  ),
  // No boundary restriction — caller controls their own local filesystem
  local_dest_dir: z.string().describe(
    'Required. Local directory to write the downloaded files into.'
  ),
});

export type ReceiveFilesInput = z.infer<typeof receiveFilesSchema>;

export async function receiveFiles(input: ReceiveFilesInput, extra?: any): Promise<string | TransferFailure> {
  const agentOrError = resolveMember(input.member_id, input.member_name);
  if (typeof agentOrError === 'string') return transferFailure(agentOrError, 'member-unavailable');
  let agent: Agent;
  try {
    agent = await ensureCloudReady(agentOrError as Agent); // auto-start if stopped
  } catch (err: any) {
    return transferFailure(`Failed to download files from "${(agentOrError as Agent).friendlyName}": ${err.message}`, 'member-unavailable');
  }

  // Path security: verify each remote_path stays within work_folder
  for (const remotePath of input.remote_paths) {
    if (remotePath.includes('\0')) {
      return transferFailure(`⛔ Invalid remote_path: null bytes are not allowed.`, 'invalid-input');
    }
    if (agent.agentType === 'local') {
      const resolved = path.resolve(agent.workFolder, remotePath);
      const workFolderNorm = path.resolve(agent.workFolder);
      if (resolved !== workFolderNorm && !resolved.startsWith(workFolderNorm + path.sep)) {
        return transferFailure(`remote_path "${remotePath}" resolves outside member work_folder — read blocked`, 'path-blocked');
      }
    } else {
      if (!isContainedInWorkFolder(agent.workFolder, remotePath)) {
        return transferFailure(`remote_path "${remotePath}" resolves outside member work_folder — read blocked`, 'path-blocked');
      }
    }
  }

  // Pre-flight: both strategies flatten downloads into local_dest_dir by
  // basename, so files that share one would silently overwrite each other
  // (same check as send_files).
  const sourceByBasename = new Map<string, string>();
  const collisionLines: string[] = [];
  for (const remotePath of input.remote_paths) {
    const filename = agent.agentType === 'local'
      ? path.basename(path.resolve(agent.workFolder, remotePath))
      : path.posix.basename(toSftpPath(resolveRemotePath(agent.workFolder, remotePath), agent.os));
    const first = sourceByBasename.get(filename);
    if (first !== undefined) {
      collisionLines.push(`  ${filename}: "${first}" and "${remotePath}"`);
    } else {
      sourceByBasename.set(filename, remotePath);
    }
  }
  if (collisionLines.length > 0) {
    return transferFailure(`[ERR] Basename collision: these files share a name and would overwrite each other at destination:\n${collisionLines.join('\n')}\nDownload them into separate destination directories.`, 'invalid-input');
  }

  const strategy = getStrategy(agent);

  const pathSummary = input.remote_paths[0] ?? '';
  const scope = new LogScope('receive_files', `${input.remote_paths.length} file(s) ← ${agent.friendlyName}:${pathSummary}`, agent);

  const releaseBusy = markBusy(agent.id);

  try {
    const result = await strategy.receiveFiles(input.remote_paths, input.local_dest_dir, extra?.signal);

    touchAgent(agent.id);

    let output = '';

    if (result.success.length > 0) {
      output += `✅ Successfully downloaded ${result.success.length} file(s) from ${agent.friendlyName}:\n`;
      for (const f of result.success) {
        output += `  - ${f}\n`;
      }
    }

    if (result.failed.length > 0) {
      output += `\n❌ Failed to download ${result.failed.length} file(s):\n`;
      for (const f of result.failed) {
        output += `  - ${f.path}: ${f.error}\n`;
      }
    }

    output += `\nLocal destination: ${input.local_dest_dir}`;

    if (result.failed.length > 0 && result.success.length > 0)
      scope.fail(`${result.success.length} ok, ${result.failed.length} failed`);
    else if (result.failed.length > 0)
      scope.abort(`all ${result.failed.length} file(s) failed`);
    else
      scope.ok(`${result.success.length} file(s)`);

    releaseBusy();
    if (result.failed.length > 0) return transferFailure(output, result.success.length > 0 ? 'partial' : 'failed');
    return output;
  } catch (err: any) {
    const isOffline = agent.agentType !== 'local' && !!(err.message && /ssh|network|econnrefused|ehostunreach|connection timed out/i.test(err.message));
    releaseBusy(isOffline ? 'offline' : 'idle');
    scope.abort(err.message);
    return transferFailure(`Failed to download files from "${agent.friendlyName}": ${err.message}`, 'failed');
  } finally {
    releaseBusy();
  }
}
