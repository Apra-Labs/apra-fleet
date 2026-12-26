// Resolve a repository folder a FULL session's call asked for (repo_folder)
// under the MCP client roots that session opened.
//
// This is a trust boundary: the caller's text becomes a filesystem path. The
// rules below run in order, and the first one is text only, so `..`, another
// drive or a network path is refused before any disk, git or network access.
//
//   1. Resolve the input against every root as text (path.resolve) and keep
//      the candidates that lie inside that root (case-insensitive on win32).
//      An absolute input may also lie inside the root's real path, which is
//      how fleet itself prints folders. Only the root is read for that, never
//      anything the caller named.
//   2. Exactly one candidate must exist as a folder. The same folder found
//      through two spellings of the same opened folder counts once.
//   3. Compare again with the real paths of root and candidate, so a symlink
//      or junction leading outside is refused -- also one leading into
//      another opened folder, whose text says the link leaves its folder.
//   4. Take the repository top level. Refuse it when the real folder is not
//      inside it (core.worktree pointing elsewhere), or when the folder and
//      the top level use different git directories (a repository nested in
//      another whose core.worktree points at the containing one). Accept it when it lies
//      strictly inside a root, or when the requested folder is itself a root; otherwise the
//      folder only belongs to the repository around the root (a plain
//      subfolder, an empty submodule, a broken .git) and is refused.
//   5. Return the top level's real path, so every spelling of a folder names
//      one KB provider and one code index. The origin is not checked here:
//      code_* tools do not need one.

import fs from 'node:fs';
import path from 'node:path';
import { KbSelfError, readGit, type GitRead } from './kb-self.js';
import { redactUserInfo, startsWithUserInfo } from './repo-folder-redact.js';

export type RepoFolderErrorCode = 'E-REPO-FOLDER-INVALID' | 'E-REPO-FOLDER-UNSUPPORTED';

export class RepoFolderError extends Error {
  readonly code: RepoFolderErrorCode;
  readonly remediation: string;
  constructor(code: RepoFolderErrorCode, problem: string, remediation: string) {
    // Every problem text may quote the requested folder, or a path resolved
    // from it: credentials typed into a pasted URL are removed here, once.
    super(redactUserInfo(`${code}: ${problem} Remediation: ${remediation}`));
    this.name = 'RepoFolderError';
    this.code = code;
    this.remediation = remediation;
  }
}

interface Candidate {
  /** The input resolved against the roots below, as text. */
  folder: string;
  /** Every root the folder lies inside. */
  roots: string[];
}

const IS_WINDOWS = process.platform === 'win32';

function sameCase(p: string): string {
  return IS_WINDOWS ? p.toLowerCase() : p;
}

/**
 * The path of `folder` relative to `root`, or null when it lies outside:
 * path.relative gives an absolute path (another drive, a network share) or
 * its first segment is exactly '..' (a folder named '..foo' is inside).
 * Text only; '' means the folder is the root itself.
 */
function relativeInside(root: string, folder: string): string | null {
  const rel = path.relative(sameCase(root), sameCase(folder));
  if (path.isAbsolute(rel)) return null;
  if (rel.split(path.sep)[0] === '..') return null;
  return rel;
}

function relativeHint(): string {
  const gitBash = IS_WINDOWS
    ? " A Git Bash path such as '/d/work/widgets' is not a Windows path; write 'D:\\work\\widgets' or a path relative to the opened folder."
    : '';
  return `Pass a folder relative to the folder the client opened (for example 'widgets'), or an absolute path inside it.${gitBash}`;
}

function listRoots(roots: readonly string[]): string {
  return roots.map(r => `'${r}'`).join(', ');
}

function outsideError(repoFolder: string, resolved: readonly string[], roots: readonly string[]): RepoFolderError {
  return new RepoFolderError(
    'E-REPO-FOLDER-INVALID',
    `The requested repository folder '${repoFolder}' resolves to ${listRoots(resolved)}, which is outside every folder the client opened (${listRoots(roots)}).`,
    relativeHint(),
  );
}

/** The real path of `folder`, or null when it does not resolve. */
function realPathOrNull(folder: string): string | null {
  try {
    return fs.realpathSync.native(folder);
  } catch {
    return null;
  }
}

/** True when the absolute `folder` lies, as text, inside the real path of `root`. */
function insideRealRoot(root: string, folder: string): boolean {
  const realRoot = realPathOrNull(root);
  return realRoot !== null && relativeInside(realRoot, folder) !== null;
}

/** Rule 1: candidates inside some root, compared as text only. */
function textCandidates(rootFolders: readonly string[], repoFolder: string): Candidate[] {
  const byKey = new Map<string, Candidate>();
  for (const root of rootFolders) {
    const folder = path.resolve(root, repoFolder);
    if (relativeInside(root, folder) === null && !(path.isAbsolute(repoFolder) && insideRealRoot(root, folder))) continue;
    const key = sameCase(folder);
    const known = byKey.get(key);
    if (known) known.roots.push(root);
    else byKey.set(key, { folder, roots: [root] });
  }
  return [...byKey.values()];
}

function isDirectory(folder: string): boolean {
  try {
    return fs.statSync(folder).isDirectory();
  } catch {
    return false;
  }
}

/** Identifies a candidate by the real paths of its folder and of its opened folders. */
function realKey(candidate: Candidate): string {
  const roots = candidate.roots.map(r => sameCase(realPathOrNull(r) ?? r));
  return JSON.stringify([sameCase(realPathOrNull(candidate.folder) ?? candidate.folder), ...[...new Set(roots)].sort()]);
}

/** Rule 2: exactly one candidate exists as a folder. */
function existingCandidate(candidates: readonly Candidate[], repoFolder: string): Candidate {
  const existing = candidates.filter(c => isDirectory(c.folder));
  // One folder opened under two spellings (directly and through a link) is not
  // ambiguous. The opened folders must match too: a link into ANOTHER opened
  // folder has the same real path, and rule 3 must still see it.
  if (existing.length > 1 && new Set(existing.map(realKey)).size === 1) return existing[0];
  if (existing.length === 0) {
    throw new RepoFolderError(
      'E-REPO-FOLDER-INVALID',
      `The requested repository folder '${repoFolder}' resolves to ${listRoots(candidates.map(c => c.folder))}, which does not exist or is not a folder.`,
      relativeHint(),
    );
  }
  if (existing.length > 1) {
    throw new RepoFolderError(
      'E-REPO-FOLDER-INVALID',
      `The requested repository folder '${repoFolder}' exists under more than one folder the client opened (${listRoots(existing.map(c => c.folder))}), so it is ambiguous.`,
      'Pass the absolute path of the repository folder you mean.',
    );
  }
  return existing[0];
}

/** Rule 3: the real roots that still contain the real candidate. */
function realRootsContaining(candidate: Candidate, realFolder: string): string[] {
  const kept: string[] = [];
  for (const root of candidate.roots) {
    const realRoot = realPathOrNull(root);
    if (realRoot !== null && relativeInside(realRoot, realFolder) !== null) kept.push(realRoot);
  }
  return kept;
}

/** The real paths of the roots that still resolve. */
function realRootsOf(rootFolders: readonly string[]): string[] {
  // A root that no longer resolves contains nothing.
  return rootFolders.map(realPathOrNull).filter((r): r is string => r !== null);
}

const GIT_UNREADABLE_FIX = "Retry the call; if it keeps failing, run 'git rev-parse --show-toplevel' in that folder and fix what it reports.";

/** The real path of the git directory git uses from `folder`; refused when git cannot tell. */
function gitDirOf(folder: string): string {
  const read: GitRead = readGit(folder, ['rev-parse', '--absolute-git-dir'], { ceiling: false });
  if (read.kind !== 'ok') {
    throw new RepoFolderError(
      'E-REPO-FOLDER-INVALID',
      `git could not read the repository of the requested folder at '${folder}' (${read.reason}), so which repository it belongs to is unknown.`,
      GIT_UNREADABLE_FIX,
    );
  }
  return realPathOrNull(read.out) ?? path.resolve(read.out);
}

/**
 * Rule 4, second half: the folder and its top level must be ONE repository.
 * A repository nested inside another whose core.worktree points at the
 * containing one reports that one as its top level, which does contain the
 * folder; only the git directory each uses tells them apart. A plain
 * subfolder uses the same git directory as its top level.
 */
function assertSameGitDir(realFolder: string, realTop: string): void {
  const folderGitDir = gitDirOf(realFolder);
  const topGitDir = gitDirOf(realTop);
  if (sameCase(folderGitDir) === sameCase(topGitDir)) return;
  throw new RepoFolderError(
    'E-REPO-FOLDER-INVALID',
    `The requested repository folder '${realFolder}' and its git top level '${realTop}' are different repositories (git directory '${folderGitDir}' versus '${topGitDir}': the repository's core.worktree points at the folder around it), so the call would be answered from a different repository than the one requested.`,
    `Pass the folder of a repository whose work tree is its own folder, or pass '${realTop}' to use the repository there.`,
  );
}

/** A scheme of two or more characters then '://' (a one-letter drive is not one). */
const URL_INPUT = /^[a-z][a-z0-9+.-]+:\/\//i;

/**
 * Resolve `repoFolder` (absolute, or relative to an opened folder) under the
 * client roots `rootFolders`, and return the real path of the top level of
 * the git repository it names. Throws RepoFolderError E-REPO-FOLDER-INVALID
 * when the folder is outside every root, missing or a file, ambiguous, outside
 * its own git top level (core.worktree) or only part of the repository around
 * a root, and KbSelfError E-SELF-NOT-A-REPO when it is
 * in no git repository.
 */
export function selectRepoFolder(rootFolders: readonly string[], repoFolder: string): string {
  if (URL_INPUT.test(repoFolder)) {
    // Refused before any path.resolve so no resolved path (and no unredacted
    // backslash form of the URL) can reach the message.
    throw new RepoFolderError(
      'E-REPO-FOLDER-INVALID',
      `The requested repository folder '${repoFolder}' is a URL, and a URL is not a folder.`,
      'Pass a folder path (absolute, or relative to an opened folder), not a clone URL.',
    );
  }
  if (startsWithUserInfo(repoFolder)) {
    // Not quoted: without a scheme nothing marks where the password starts.
    throw new RepoFolderError(
      'E-REPO-FOLDER-INVALID',
      'The requested repository folder starts with a user name and password, so it is a clone address and not a folder; it is not repeated here.',
      'Pass a folder path (absolute, or relative to an opened folder), not a clone address.',
    );
  }
  const candidates = textCandidates(rootFolders, repoFolder);
  if (candidates.length === 0) {
    throw outsideError(repoFolder, rootFolders.map(r => path.resolve(r, repoFolder)), rootFolders);
  }
  const candidate = existingCandidate(candidates, repoFolder);
  const realFolder = fs.realpathSync.native(candidate.folder);
  const realRoots = realRootsContaining(candidate, realFolder);
  if (realRoots.length === 0) {
    const reached = realRootsOf(rootFolders).filter(root => relativeInside(root, realFolder) !== null);
    if (reached.length > 0) {
      // The link leads into ANOTHER opened folder: still refused (a link must
      // not lead out of the folder it is in), but not "outside every folder".
      throw new RepoFolderError(
        'E-REPO-FOLDER-INVALID',
        `The requested repository folder '${repoFolder}' (${candidate.folder}) is a link that leaves the opened folder it is in (${listRoots(candidate.roots)}): its real path '${realFolder}' is in another opened folder (${listRoots(reached)}). A link may not lead out of the folder it is in.`,
        `Pass the real path '${realFolder}' instead of the link.`,
      );
    }
    throw new RepoFolderError(
      'E-REPO-FOLDER-INVALID',
      `The requested repository folder '${repoFolder}' (${candidate.folder}) is a link whose real path '${realFolder}' is outside every folder the client opened (${listRoots(rootFolders)}).`,
      relativeHint(),
    );
  }
  const top = readGit(realFolder, ['rev-parse', '--show-toplevel'], { ceiling: false });
  if (top.kind === 'failed') {
    // A timeout, an ownership refusal or a broken config: not "no repository".
    throw new KbSelfError(
      'E-SELF-NOT-A-REPO',
      realFolder,
      `git could not read the requested repository folder '${realFolder}' (${top.reason}), so whether it is in a git repository is unknown.`,
      GIT_UNREADABLE_FIX,
    );
  }
  if (top.kind === 'not-a-repo' || !top.out) {
    throw new KbSelfError(
      'E-SELF-NOT-A-REPO',
      realFolder,
      `The requested repository folder '${realFolder}' is not in a git repository.`,
      'Pass the folder of an existing git repository inside the folder the client opened.',
    );
  }
  const realTop = fs.realpathSync.native(top.out);
  if (relativeInside(realTop, realFolder) === null) {
    // core.worktree can point a repository's top level somewhere else: the
    // requested folder must never be answered from a different repository.
    throw new RepoFolderError(
      'E-REPO-FOLDER-INVALID',
      `The requested repository folder '${realFolder}' is not inside its git top level '${realTop}' (the repository's core.worktree points elsewhere), so the call would be answered from a different folder than the one requested.`,
      'Pass the folder of a repository whose work tree contains that folder.',
    );
  }
  if (sameCase(realTop) !== sameCase(realFolder)) assertSameGitDir(realFolder, realTop);
  const strictlyInsideRoot = realRoots.some(root => {
    const rel = relativeInside(root, realTop);
    return rel !== null && rel !== '';
  });
  const isRoot = realRoots.some(root => sameCase(root) === sameCase(realFolder));
  if (!strictlyInsideRoot && !isRoot) {
    throw new RepoFolderError(
      'E-REPO-FOLDER-INVALID',
      `The requested repository folder '${realFolder}' is not a repository of its own: it belongs to the repository at '${realTop}', which contains the folder the client opened (a plain subfolder, an empty submodule or a broken .git).`,
      `Pass the folder of a repository inside the opened folder, or pass the opened folder ${listRoots(realRoots)} to use the repository at '${realTop}'.`,
    );
  }
  return realTop;
}
