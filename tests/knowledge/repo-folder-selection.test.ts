import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { selectRepoFolder, RepoFolderError } from '../../src/services/knowledge/repo-folder-selection.js';
import { resolveSelfAnchor, resolveSelfSession, KbSelfError } from '../../src/services/knowledge/kb-self.js';
import { resolveCodeSelf } from '../../src/tools/code-intelligence.js';
import { runWithSessionMember, getRequestedRepoFolder } from '../../src/services/tool-scope.js';
import { toSessionRoots } from '../../src/services/session-roots.js';
import { addAgent } from '../../src/services/registry.js';
import { makeTestLocalAgent, backupAndResetRegistry, restoreRegistry } from '../test-helpers.js';
import { GIT_HEAVY_TIMEOUT_MS } from '../helpers/git-timeout.js';

// selectRepoFolder (src/services/knowledge/repo-folder-selection.ts) and the
// FULL-session (self) resolution that uses it when a call asks for a
// repository folder (src/services/knowledge/kb-self.ts).
//
// Fixture: real git repositories in one temp scratch folder:
//   scratch/parent/widgets       repo, origin https://example.test/widgets.git
//   scratch/parent/gadgets       repo, origin https://example.test/gadgets.git
//   scratch/parent/widgets-wt    a real `git worktree` of widgets
//   scratch/parent/no-origin     repo without an origin
//   scratch/parent/plain         plain folder
//   scratch/parent/..foo         repo with an origin (name starting with dots)
//   scratch/parent/link-to-outside  junction (Windows) / symlink to outside
//   scratch/outside              repo next to parent, never inside a root
// No mocks: real git, real filesystem. The registry is the isolated test
// registry (backupAndResetRegistry / restoreRegistry); the scratch folder is
// removed in afterAll.

const WIN = process.platform === 'win32';
const GIT_ID = ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false'];

let scratch: string;
let parent: string;
let outside: string;
let memberId = '';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function mkdir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function gitRepo(dir: string, origin?: string, commit = false): string {
  mkdir(dir);
  git(dir, 'init', '-q');
  if (origin) git(dir, 'remote', 'add', 'origin', origin);
  if (commit) {
    fs.writeFileSync(path.join(dir, 'README.md'), 'fixture\n');
    git(dir, 'add', 'README.md');
    git(dir, 'commit', '-q', '-m', 'init');
  }
  return dir;
}

const real = (p: string) => fs.realpathSync.native(p);
const rootsOf = (...folders: string[]) => toSessionRoots(folders.map(f => ({ uri: pathToFileURL(f).href })));

/** Run fn as a FULL session tool call that sees `roots` and asked for `repoFolder`. */
function asFull<T>(roots: ReturnType<typeof rootsOf> | undefined, fn: () => T, repoFolder?: string): T {
  return runWithSessionMember(undefined, fn, { roots, repoFolder, repoFolderSupported: true });
}

function errorOf(fn: () => unknown): Error & { code?: string } {
  try {
    fn();
  } catch (e) {
    if (e instanceof RepoFolderError || e instanceof KbSelfError) return e;
    throw e;
  }
  throw new Error('expected a RepoFolderError or KbSelfError');
}

const codeOf = (fn: () => unknown) => errorOf(fn).code;

/** A drive letter other than the one `folder` is on. */
function otherDrive(folder: string): string {
  return folder.slice(0, 1).toUpperCase() === 'D' ? 'E' : 'D';
}

beforeAll(() => {
  backupAndResetRegistry();
  scratch = real(fs.mkdtempSync(path.join(os.tmpdir(), 'repo-folder-selection-')));
  parent = mkdir(path.join(scratch, 'parent'));
  const widgets = gitRepo(path.join(parent, 'widgets'), 'https://example.test/widgets.git', true);
  mkdir(path.join(widgets, 'src', 'deep'));
  gitRepo(path.join(parent, 'gadgets'), 'https://example.test/gadgets.git');
  git(widgets, 'worktree', 'add', '-q', path.join(parent, 'widgets-wt'));
  gitRepo(path.join(parent, 'no-origin'));
  mkdir(path.join(parent, 'plain'));
  gitRepo(path.join(parent, '..foo'), 'https://example.test/dotfoo.git');
  outside = gitRepo(path.join(scratch, 'outside'), 'https://example.test/outside.git');
  fs.symlinkSync(outside, path.join(parent, 'link-to-outside'), WIN ? 'junction' : 'dir');

  const memberWork = gitRepo(path.join(scratch, 'member-work'), 'https://example.test/member-work.git');
  const agent = makeTestLocalAgent({ friendlyName: `repo-folder-member-${path.basename(scratch)}`, workFolder: memberWork });
  addAgent(agent);
  memberId = agent.id;
}, GIT_HEAVY_TIMEOUT_MS);

afterAll(() => {
  restoreRegistry();
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
}, GIT_HEAVY_TIMEOUT_MS);

describe('selectRepoFolder: accepted folders', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it.each([
    ['relative', () => 'widgets', 'widgets'],
    ['absolute', () => path.join(parent, 'widgets'), 'widgets'],
    ['subfolder', () => 'widgets/src/deep', 'widgets'],
    ['trailing slash', () => 'widgets/', 'widgets'],
    ['worktree keeps its own folder', () => 'widgets-wt', 'widgets-wt'],
    ['name starting with dots', () => '..foo', '..foo'],
    ['no origin (kb refuses it later)', () => 'no-origin', 'no-origin'],
  ])('%s', (_n, input, expected) => {
    expect(selectRepoFolder([parent], input())).toBe(real(path.join(parent, expected)));
  });
});

describe('selectRepoFolder: refused folders', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it.each([
    ['escape', () => '../outside', 'E-REPO-FOLDER-INVALID'],
    ['absolute outside', () => outside, 'E-REPO-FOLDER-INVALID'],
    ['link to outside', () => 'link-to-outside', 'E-REPO-FOLDER-INVALID'],
    ['missing', () => 'nope', 'E-REPO-FOLDER-INVALID'],
    ['plain folder', () => 'plain', 'E-SELF-NOT-A-REPO'],
  ])('refuses %s', (_n, input, code) => {
    expect(codeOf(() => selectRepoFolder([parent], input()))).toBe(code);
  });

  it('an outside folder names the resolved path and asks for a relative path', () => {
    const err = errorOf(() => selectRepoFolder([parent], '../outside'));
    expect(err.message).toContain(path.resolve(parent, '../outside'));
    expect(err.message).toMatch(/outside every folder the client opened/);
    expect(err.message).toMatch(/relative to the folder the client opened/);
  });

  it('a missing folder names the resolved path and says it does not exist', () => {
    const err = errorOf(() => selectRepoFolder([parent], 'nope'));
    expect(err.message).toContain(path.join(parent, 'nope'));
    expect(err.message).toMatch(/does not exist/);
  });

  it('a relative folder found under two roots is refused and asks for an absolute path', () => {
    const second = mkdir(path.join(scratch, 'second-root'));
    gitRepo(path.join(second, 'widgets'), 'https://example.test/widgets-copy.git');
    const err = errorOf(() => selectRepoFolder([parent, second], 'widgets'));
    expect(err.code).toBe('E-REPO-FOLDER-INVALID');
    expect(err.message).toMatch(/more than one folder/);
    expect(err.message).toMatch(/absolute path/);
    expect(selectRepoFolder([parent, second], path.join(second, 'widgets'))).toBe(real(path.join(second, 'widgets')));
  });

  it('a network path (//192.0.2.1/share/repo) is refused as outside, not as missing', () => {
    const err = errorOf(() => selectRepoFolder([parent], '//192.0.2.1/share/repo'));
    expect(err.code).toBe('E-REPO-FOLDER-INVALID');
    expect(err.message).toMatch(/outside every folder the client opened/);
    expect(err.message).not.toMatch(/does not exist/);
  });

  it.skipIf(!WIN)('on Windows, different case returns the same string', () => {
    const expected = real(path.join(parent, 'widgets'));
    expect(selectRepoFolder([parent], 'WIDGETS')).toBe(expected);
    expect(selectRepoFolder([parent.toUpperCase()], 'widgets')).toBe(expected);
    expect(selectRepoFolder([parent], path.join(parent, 'widgets').toUpperCase())).toBe(expected);
  });

  it.skipIf(!WIN)('on Windows, a relative widgets\\ with different case resolves to the same repository', () => {
    expect(selectRepoFolder([parent], 'Widgets\\')).toBe(real(path.join(parent, 'widgets')));
  });

  it.skipIf(!WIN)('on Windows, a folder on another drive is refused as outside', () => {
    const err = errorOf(() => selectRepoFolder([parent], `${otherDrive(parent)}:\\work\\widgets`));
    expect(err.code).toBe('E-REPO-FOLDER-INVALID');
    expect(err.message).toMatch(/outside every folder the client opened/);
    expect(err.message).toMatch(/Git Bash/);
  });
});

describe('selectRepoFolder: a folder opened through a link', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  let link: string;
  beforeAll(() => {
    link = path.join(scratch, 'parent-link');
    fs.symlinkSync(parent, link, WIN ? 'junction' : 'dir');
  }, GIT_HEAVY_TIMEOUT_MS);

  it('the real path fleet prints is accepted back, and one outside is still refused', () => {
    const printed = selectRepoFolder([link], 'widgets');
    expect(printed).toBe(real(path.join(parent, 'widgets')));
    expect(selectRepoFolder([link], printed)).toBe(printed);
    expect(codeOf(() => selectRepoFolder([link], outside))).toBe('E-REPO-FOLDER-INVALID');
    expect(codeOf(() => selectRepoFolder([link], path.join(parent, 'link-to-outside')))).toBe('E-REPO-FOLDER-INVALID');
  });

  it('one folder opened directly and through a link does not make a relative path ambiguous', () => {
    for (const roots of [[parent, link], [link, parent]]) {
      expect(selectRepoFolder(roots, 'widgets')).toBe(real(path.join(parent, 'widgets')));
    }
  });

  it('a relative path that is a link into another opened folder stays ambiguous', () => {
    const first = mkdir(path.join(scratch, 'amb-first'));
    const second = mkdir(path.join(scratch, 'amb-second'));
    gitRepo(path.join(second, 'tool'), 'https://example.test/tool.git');
    fs.symlinkSync(path.join(second, 'tool'), path.join(first, 'tool'), WIN ? 'junction' : 'dir');
    const err = errorOf(() => selectRepoFolder([first, second], 'tool'));
    expect(err.code).toBe('E-REPO-FOLDER-INVALID');
    expect(err.message).toMatch(/more than one folder/);
  });
});

describe('selectRepoFolder: a repository git cannot read', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('a broken git config is reported as unreadable, not as no repository', () => {
    const broken = gitRepo(path.join(parent, 'broken-config'), 'https://example.test/broken.git');
    fs.appendFileSync(path.join(broken, '.git', 'config'), '[core]\n\tbare = notabool\n');
    const err = errorOf(() => selectRepoFolder([parent], 'broken-config'));
    expect(err.message).toMatch(/git could not read/);
    expect(err.message).toMatch(/exited with status 128/);
    expect(err.message).not.toMatch(/is not in a git repository/);
    expect(err.message).not.toMatch(/core\.worktree/);
  });
});

describe('selectRepoFolder: repositories inside repositories', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('a parent that is an origin-less repository still reaches a child repository', () => {
    const nest = gitRepo(path.join(scratch, 'nest'));
    const inner = gitRepo(path.join(nest, 'inner'), 'https://example.test/inner.git');
    expect(selectRepoFolder([nest], 'inner')).toBe(real(inner));
  });

  it('in a parent repository with an origin, a plain subfolder, an empty submodule and a child with an empty .git are refused and name both folders', () => {
    const host = gitRepo(path.join(scratch, 'host'), 'https://example.test/host.git', true);
    mkdir(path.join(host, 'plain-sub'));
    // An uninitialised submodule: a gitlink in the index, an empty folder on disk.
    const widgetsHead = git(path.join(parent, 'widgets'), 'rev-parse', 'HEAD');
    mkdir(path.join(host, 'empty-sub'));
    fs.writeFileSync(path.join(host, '.gitmodules'), '[submodule "empty-sub"]\n\tpath = empty-sub\n\turl = https://example.test/widgets.git\n');
    git(host, 'update-index', '--add', '--cacheinfo', `160000,${widgetsHead},empty-sub`);
    mkdir(path.join(host, 'broken-child', '.git'));
    for (const child of ['plain-sub', 'empty-sub', 'broken-child']) {
      const err = errorOf(() => selectRepoFolder([host], child));
      expect(err.code, child).toBe('E-REPO-FOLDER-INVALID');
      expect(err.message, child).toContain(real(path.join(host, child)));
      expect(err.message, child).toContain(real(host));
      // Setting up a repository there is never the advice: the caller may not own the folder.
      expect(err.message, child).not.toMatch(/initiali[sz]e/i);
      // Omitting the folder could pick another opened folder; the advice names one that works.
      expect(err.message, child).not.toMatch(/omit/i);
      expect(err.message, child).toContain(`pass the opened folder '${real(host)}'`);
      expect(selectRepoFolder([parent, host], real(host)), child).toBe(real(host));
    }
  });

  it('the opened folder itself is accepted when it is a subfolder of a repository', () => {
    const root = path.join(parent, 'widgets', 'src');
    expect(selectRepoFolder([root], root)).toBe(real(path.join(parent, 'widgets')));
    expect(selectRepoFolder([root], '.')).toBe(real(path.join(parent, 'widgets')));
  });
});

describe('selectRepoFolder: core.worktree pointing elsewhere and a file', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('a repository whose core.worktree points at a sibling folder is refused and names both folders', () => {
    const a = gitRepo(path.join(parent, 'cw-a'), 'https://example.test/cw-a.git');
    const b = mkdir(path.join(parent, 'cw-b'));
    git(a, 'config', 'core.worktree', b);
    const err = errorOf(() => selectRepoFolder([parent], 'cw-a'));
    expect(err.code).toBe('E-REPO-FOLDER-INVALID');
    expect(err.message).toContain(real(a));
    expect(err.message).toContain(real(b));
    expect(err.message).toMatch(/core\.worktree/);
  });

  it('an opened root whose core.worktree points outside it, requested as ".", is refused and names both folders', () => {
    const root = gitRepo(path.join(scratch, 'cw-root'), 'https://example.test/cw-root.git');
    const elsewhere = mkdir(path.join(scratch, 'cw-elsewhere'));
    git(root, 'config', 'core.worktree', elsewhere);
    const err = errorOf(() => selectRepoFolder([root], '.'));
    expect(err.code).toBe('E-REPO-FOLDER-INVALID');
    expect(err.message).toContain(real(root));
    expect(err.message).toContain(real(elsewhere));
  });

  it('a repo_folder naming a file is refused as not a folder', () => {
    const file = path.join(parent, 'widgets', 'README.md');
    const err = errorOf(() => selectRepoFolder([parent], 'widgets/README.md'));
    expect(err.code).toBe('E-REPO-FOLDER-INVALID');
    expect(err.message).toContain(file);
    expect(err.message).toMatch(/not a folder/);
  });

  it('a folder in no git repository: E-SELF-NOT-A-REPO whose text has neither git init nor git remote add', () => {
    const err = errorOf(() => selectRepoFolder([parent], 'plain'));
    expect(err.code).toBe('E-SELF-NOT-A-REPO');
    expect(err.message).toMatch(/existing git repository/);
    expect(err.message).not.toContain('git init');
    expect(err.message).not.toContain('git remote add');
  });
});

describe('kb (self) and code (self) resolution with a requested folder',{ timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('through resolveSelfAnchor: the requested folder wins over the first root, and omitting it returns the first root as before', () => {
    const gadgets = path.join(parent, 'gadgets');
    const roots = rootsOf(gadgets, parent);
    expect(asFull(roots, () => resolveSelfAnchor(), 'widgets').folder).toBe(real(path.join(parent, 'widgets')));
    expect(asFull(roots, () => resolveSelfAnchor()).folder).toBe(gadgets);
  });

  it('a requested repository without an origin: resolveCodeSelf returns it, resolveSelfAnchor throws E-SELF-NO-REMOTE naming the folder', () => {
    const roots = rootsOf(parent);
    const noOrigin = real(path.join(parent, 'no-origin'));
    expect(asFull(roots, () => resolveCodeSelf(), 'no-origin').repo).toBe(noOrigin);
    const err = asFull(roots, () => errorOf(() => resolveSelfAnchor()), 'no-origin');
    expect(err).toBeInstanceOf(KbSelfError);
    expect(err.code).toBe('E-SELF-NO-REMOTE');
    expect(err.message).toContain(noOrigin);
    expect(err.message).not.toMatch(/offered no MCP roots/);
  });

  it('with a requested folder, resolveCodeSelf and resolveSelfAnchor return the same folder', () => {
    const { kb, code } = asFull(rootsOf(parent), () => ({ kb: resolveSelfAnchor(), code: resolveCodeSelf() }), 'gadgets');
    expect(kb.folder).toBe(real(path.join(parent, 'gadgets')));
    expect(code.repo).toBe(kb.folder);
  });

  it('a requested folder with no usable roots is refused as unsupported, never answered from the server folder', () => {
    const err = asFull(undefined, () => errorOf(() => resolveSelfSession()), 'widgets');
    expect(err.code).toBe('E-REPO-FOLDER-UNSUPPORTED');
    expect(err.message).toMatch(/Open the client inside the repository/);
  });

  it('a member session never reads the requested folder', () => {
    const seen = runWithSessionMember(memberId, () => ({
      requested: getRequestedRepoFolder(),
      self: resolveSelfSession(),
      kb: resolveSelfAnchor(),
    }), { roots: rootsOf(parent), repoFolder: 'gadgets', repoFolderSupported: true });
    expect(seen.requested).toBeUndefined();
    expect(seen.self.memberId).toBe(memberId);
    expect(seen.self.requested).toBeUndefined();
    expect(seen.kb.folder).toBe(path.join(scratch, 'member-work'));
  });
});

describe('selectRepoFolder: the folder and its top level must be one repository', { timeout: GIT_HEAVY_TIMEOUT_MS }, () => {
  it('a repository inside another whose core.worktree points at the containing one is refused and names both folders', () => {
    // The opened folder holds outer, so outer is strictly inside it: only the
    // git directory tells the nested repository apart from outer.
    const opened = mkdir(path.join(scratch, 'cw-nested-opened'));
    const outer = gitRepo(path.join(opened, 'outer'), 'https://example.test/cw-outer.git', true);
    const inner = gitRepo(path.join(outer, 'inner'), 'https://example.test/cw-inner.git');
    git(inner, 'config', 'core.worktree', outer);
    expect(real(git(inner, 'rev-parse', '--show-toplevel'))).toBe(real(outer));

    for (const requested of [path.join('outer', 'inner'), inner]) {
      const err = errorOf(() => selectRepoFolder([opened], requested));
      expect(err.code, requested).toBe('E-REPO-FOLDER-INVALID');
      expect(err.message, requested).toContain(real(inner));
      expect(err.message, requested).toContain(real(outer));
      expect(err.message, requested).toMatch(/different repositories/);
    }
    // outer itself is still answered from outer.
    expect(selectRepoFolder([opened], 'outer')).toBe(real(outer));
  });

  it('a subfolder, a linked worktree, an initialised submodule and a child of an origin-less parent are accepted, also from a subfolder', () => {
    const opened = mkdir(path.join(scratch, 'one-repo-opened'));
    // Plain subfolder of a repository.
    const plainRepo = gitRepo(path.join(opened, 'plain-repo'), 'https://example.test/plain-repo.git', true);
    mkdir(path.join(plainRepo, 'a', 'b'));
    // Linked worktree (its git directory is under plain-repo/.git/worktrees).
    const worktree = path.join(opened, 'plain-repo-wt');
    git(plainRepo, 'worktree', 'add', '-q', worktree);
    mkdir(path.join(worktree, 'extra'));
    // Initialised submodule, added from a local repository.
    const superRepo = gitRepo(path.join(opened, 'super'), 'https://example.test/super.git', true);
    git(superRepo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', plainRepo, 'sub');
    mkdir(path.join(superRepo, 'sub', 'extra'));
    // Child repository of an origin-less parent.
    const nest = gitRepo(path.join(opened, 'origin-less'));
    const child = gitRepo(path.join(nest, 'child'), 'https://example.test/child.git');
    mkdir(path.join(child, 'extra'));

    const cases: Array<[string[], string, string]> = [
      [[opened], path.join('plain-repo', 'a', 'b'), plainRepo],
      [[opened], 'plain-repo-wt', worktree],
      [[opened], path.join('plain-repo-wt', 'extra'), worktree],
      [[superRepo], 'sub', path.join(superRepo, 'sub')],
      [[superRepo], path.join('sub', 'extra'), path.join(superRepo, 'sub')],
      [[nest], 'child', child],
      [[nest], path.join('child', 'extra'), child],
    ];
    for (const [roots, requested, expected] of cases) {
      expect(selectRepoFolder(roots, requested), requested).toBe(real(expected));
    }
  });

  it('a link in one opened folder leading into another opened folder is refused, and the text says the link leaves its folder', () => {
    const first = mkdir(path.join(scratch, 'opened-first'));
    const second = mkdir(path.join(scratch, 'opened-second'));
    const target = gitRepo(path.join(second, 'target'), 'https://example.test/target.git');
    const link = path.join(first, 'to-second');
    fs.symlinkSync(target, link, WIN ? 'junction' : 'dir');

    for (const requested of ['to-second', link]) {
      const err = errorOf(() => selectRepoFolder([first, second], requested));
      expect(err.code, requested).toBe('E-REPO-FOLDER-INVALID');
      expect(err.message, requested).toMatch(/leaves the opened folder it is in/);
      expect(err.message, requested).toContain(first);
      expect(err.message, requested).toContain(real(target));
      expect(err.message, requested).not.toMatch(/outside every folder the client opened/);
    }
    // The real path itself is accepted.
    expect(selectRepoFolder([first, second], target)).toBe(real(target));
  });
});
