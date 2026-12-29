// The origin remote of a requested repository folder, read ONCE per call.
//
// A call that passed repo_folder names its repository in four places: the KB
// store it reads/writes (the slug, kb-providers.ts), the X-Repository header an
// http KB provider sends, the Repository reply line and the kb call log
// (tool-registry.ts). Each used to read the origin itself, so a git failure or
// timeout on one read (with a good read on another) let them name different
// repositories, and the slug read fell back to the folder name. This module
// reads it once, keeps the result in the call context, and tells a failed read
// apart from a folder that has no origin, so a caller can refuse instead of
// guessing.

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { gitExecutable } from '../../os/git-executable.js';
import { getOriginMemoSlot, getRequestedRepoFolder } from '../tool-scope.js';

/** The outcome of reading a folder's origin remote. */
export type OriginRead =
  | { kind: 'ok'; url: string }
  /** git ran and reported that the folder has no origin remote. */
  | { kind: 'none' }
  /** git failed or timed out: the origin is unknown, not absent. */
  | { kind: 'failed'; reason: string };

// `git remote get-url origin` exits 2 when there is no remote named origin.
const NO_SUCH_REMOTE_EXIT = 2;
// git before 2.30 exits 128 for that, as it does for every fatal error.
const FATAL_EXIT = 128;
// `git config --get` exits 1 when it read the config and the key is not set.
const KEY_NOT_SET_EXIT = 1;

/** True when git reads the config of `folder` and it sets no origin URL. */
function hasNoConfiguredOrigin(folder: string, env: NodeJS.ProcessEnv): boolean {
  try {
    execFileSync(gitExecutable(), ['config', '--get', 'remote.origin.url'], {
      cwd: folder, env, timeout: 3000, stdio: 'ignore', windowsHide: true,
    });
    return false;
  } catch (err) {
    return (err as { status?: number | null }).status === KEY_NOT_SET_EXIT;
  }
}

/** What a failed `git remote get-url origin` in `folder` says about its origin. Never throws. */
export function originAfterGitFailure(folder: string, env: NodeJS.ProcessEnv, err: unknown): OriginRead {
  const e = err as { status?: number | null; code?: string; signal?: string | null };
  if (e.status === NO_SUCH_REMOTE_EXIT) return { kind: 'none' };
  if (e.status === FATAL_EXIT && hasNoConfiguredOrigin(folder, env)) return { kind: 'none' };
  if (e.code === 'ETIMEDOUT' || e.signal) return { kind: 'failed', reason: 'git did not answer within 3 seconds' };
  // git's own message is not quoted: it can echo a configured URL, which may
  // carry credentials.
  if (typeof e.status === 'number') return { kind: 'failed', reason: `'git remote get-url origin' exited with status ${e.status}` };
  return { kind: 'failed', reason: `git could not be run${e.code ? ` (${e.code})` : ''}` };
}

/** Read `folder`'s origin remote once, now. Never throws. */
export function readOrigin(folder: string): OriginRead {
  // Same ceiling as kb-self / resolveProjectSlug: the folder itself must be
  // the repository, never a checkout it merely sits inside.
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(folder) };
  try {
    const url = execFileSync(gitExecutable(), ['remote', 'get-url', 'origin'], {
      cwd: folder, env, encoding: 'utf-8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    }).trim();
    return url ? { kind: 'ok', url } : { kind: 'none' };
  } catch (err) {
    return originAfterGitFailure(folder, env, err);
  }
}

/**
 * The origin read of `folder` for the running call, when the call passed
 * repo_folder: read on first use and reused for the rest of the call.
 * Undefined when the call did not pass repo_folder (or outside a call): such a
 * caller keeps its own origin handling.
 */
export function requestedFolderOrigin(folder: string): OriginRead | undefined {
  if (getRequestedRepoFolder() === undefined) return undefined;
  const memo = getOriginMemoSlot();
  if (!memo) return undefined;
  let read = memo.get(folder) as OriginRead | undefined;
  if (read === undefined) {
    read = readOrigin(folder);
    memo.set(folder, read);
  }
  return read;
}

/** Error text for a requested folder whose origin could not be read. */
export function unreadableOriginMessage(folder: string, reason: string): string {
  return `The origin remote of the requested repository folder '${folder}' could not be read (${reason}), so the KB store it belongs to is unknown; the call was not run and no store named after the folder was used.`;
}
