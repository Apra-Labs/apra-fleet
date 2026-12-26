// The repo_folder input of kb_* and code_* tools.
//
// A FULL session opened in a folder that holds several repositories names
// the repository of each call with repo_folder. The tool wrapper
// (wrapToolBody in src/services/tool-registry.ts) is the trust boundary:
//
//   - requestedRepoFolder refuses it, with E-REPO-FOLDER-UNSUPPORTED, from a
//     member session (a member must never reach another repository's KB or
//     index) and on every kb_* tool outside REPO_FOLDER_TOOLS;
//   - withoutRepoFolder gives the handler a copy of the input without it, so
//     no handler can forward it to a remote knowledge server (which refuses
//     unknown fields) or to a code index provider.
//
// The value itself is resolved under the client roots later, per call, by
// selectRepoFolder (repo-folder-selection.ts) through the call context.

import { z } from 'zod';
import { RepoFolderError } from './repo-folder-selection.js';

/** The tools that accept repo_folder: six kb_* tools and the nine code_* tools. */
export const REPO_FOLDER_TOOLS: readonly string[] = Object.freeze([
  'kb_query',
  'kb_context',
  'kb_session_prime',
  'kb_capture',
  'kb_feedback',
  'kb_capabilities',
  'code_graph',
  'code_impact',
  'code_query',
  'code_context',
  'code_map',
  'code_flow',
  'code_tests',
  'code_reindex',
  'code_status',
]);

export const REPO_FOLDER_DESCRIPTION =
  'Folder of the repository this call is about, absolute or relative to the opened folder. Needed when the session was opened in a folder that holds several repositories; use the checkout you are working in. All other paths in the call are relative to that repository. Must be inside a folder the client opened. Pass it again on follow-up calls such as code_reindex and code_status. Not for member sessions.';

/** The real repo_folder key of a supporting tool's input schema. */
export const REPO_FOLDER_SHAPE = {
  repo_folder: z.string().min(1).optional().describe(REPO_FOLDER_DESCRIPTION),
};

export function isRepoFolderTool(tool: string): boolean {
  return REPO_FOLDER_TOOLS.includes(tool);
}

/**
 * The repo_folder a kb_* or code_* call asked for, or undefined when it
 * passed none (a key present with value undefined counts as absent). Throws
 * E-REPO-FOLDER-UNSUPPORTED for a member session and for a tool outside
 * REPO_FOLDER_TOOLS. The value is not validated here: selectRepoFolder does
 * that under the client roots once the call runs.
 */
export function requestedRepoFolder(tool: string, input: unknown, memberSession: boolean): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const value = (input as Record<string, unknown>).repo_folder;
  if (value === undefined) return undefined;
  if (memberSession) {
    throw new RepoFolderError(
      'E-REPO-FOLDER-UNSUPPORTED',
      `${tool} was called with repo_folder from a member session; the call was not run.`,
      "Drop it: a member's KB and code are its work folder's.",
    );
  }
  if (!isRepoFolderTool(tool)) {
    throw new RepoFolderError(
      'E-REPO-FOLDER-UNSUPPORTED',
      `${tool} does not accept repo_folder; the call was not run and no KB was changed.`,
      'Open the client inside that repository and run the tool there.',
    );
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw new RepoFolderError(
      'E-REPO-FOLDER-INVALID',
      `${tool} was called with a repo_folder that is not a non-empty string; the call was not run.`,
      'Pass the repository folder as a path relative to the folder the client opened (for example \'widgets\'), or an absolute path inside it.',
    );
  }
  return value;
}

/**
 * The input without repo_folder, as a new object; the input itself when it
 * has no repo_folder key. The original is never changed.
 */
export function withoutRepoFolder<T>(input: T): T {
  if (!input || typeof input !== 'object' || !Object.prototype.hasOwnProperty.call(input, 'repo_folder')) return input;
  const { repo_folder: _dropped, ...rest } = input as Record<string, unknown>;
  return rest as T;
}
