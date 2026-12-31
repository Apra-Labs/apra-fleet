// Everything the reviewer does with git.
//
// Two rules keep one branch from leaking into the review of another:
//   1. Each review gets a folder that did not exist before, written from one exact commit.
//   2. The member's own folder only ever holds the target branch. It is moved to an exact commit,
//      and the code index is rebuilt for that commit. Both are verified, never assumed.
// Nothing from a pull request is run, built or installed, and no git hook runs.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const NOT_REVIEWED = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$|\.(jsonl|snap)$/;
const PROJECT_DOCS = /^(docs|README\.md|CONTRIBUTING\.md|AGENTS\.md|CLAUDE\.md|requirements\.md)$/;
// Settings and MCP servers of a pull request must never be picked up by the session that reads it.
const REMOVED_FROM_COPY = ['.claude', '.mcp.json', '.codex', '.gemini', '.opencode', '.git'];
const FULL_FUNCTION_LIMIT = 60_000;
const SHA = /^[0-9a-f]{40}$/;
// core.symlinks=false: a link in a pull request becomes a plain text file, so it cannot lead a reader
// out of the review folder.
const SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.symlinks=false', '-c', 'core.fsmonitor=false'];

export class WorkspaceError extends Error {}

function git(repo, args, env = {}) {
    try {
        return execFileSync('git', ['-C', repo, ...SAFE, ...args], {
            encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
        });
    } catch (err) {
        throw new WorkspaceError(`git ${args[0]} failed: ${String(err.stderr || err.message).trim().slice(0, 500)}`);
    }
}

function requireSha(sha, what) {
    if (typeof sha !== 'string' || !SHA.test(sha)) throw new WorkspaceError(`${what} is not a full commit id: ${sha}`);
}

/** Fetches a branch and returns its commit as the server has it now. */
export function fetchBranch({ repo, branch, remote = 'origin' }) {
    git(repo, ['fetch', '--quiet', '--no-tags', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`]);
    return git(repo, ['rev-parse', `refs/remotes/${remote}/${branch}^{commit}`]).trim();
}

/** Fetches the head of a pull request and proves that it is the commit that was asked for. */
export function fetchPullRequest({ repo, number, head, remote = 'origin' }) {
    requireSha(head, 'the head of the pull request');
    git(repo, ['fetch', '--quiet', '--no-tags', remote, `+refs/pull/${number}/head:refs/pr-reviewer/${number}`]);
    const got = git(repo, ['rev-parse', `refs/pr-reviewer/${number}^{commit}`]).trim();
    if (got !== head) throw new WorkspaceError(`pull request ${number} has moved: asked for ${head}, found ${got}`);
}

/** Throws unless the member's folder holds exactly `commit`, with no changed file. */
export function verifyTarget({ folder, commit }) {
    const at = git(folder, ['rev-parse', 'HEAD^{commit}']).trim();
    if (at !== commit) throw new WorkspaceError(`the member's folder is at ${at}, not at ${commit}`);
    const changed = git(folder, ['status', '--porcelain', '--untracked-files=all']).trim();
    if (changed) throw new WorkspaceError(`the member's folder has changed files: ${changed.split('\n').slice(0, 5).join(', ')}`);
}

export function indexedCommit(folder) {
    try {
        return JSON.parse(fs.readFileSync(path.join(folder, '.gitnexus', 'meta.json'), 'utf8')).lastCommit ?? null;
    } catch {
        return null;
    }
}

const onBranch = (folder) => { try { return git(folder, ['symbolic-ref', '--quiet', '--short', 'HEAD']).trim(); } catch { return null; } };

/**
 * Moves the member's folder to a commit of the target branch and makes the code index match.
 * Ignored files stay: the index itself, and the member's own settings. This leaves the folder on no branch,
 * so changed files in a folder that is on one are somebody's work: they are not touched.
 * @returns {boolean} whether the index was rebuilt
 */
export function moveTarget({ folder, commit, buildIndex }) {
    requireSha(commit, 'the target commit');
    const changed = git(folder, ['status', '--porcelain', '--untracked-files=all']).trim();
    const branch = changed && onBranch(folder);
    if (branch) throw new WorkspaceError(`${folder} is on branch ${branch} and has changed files. The reviewer needs a clone of its own, because it overwrites the folder: ${changed.split('\n').slice(0, 5).join(', ')}`);
    if (changed || git(folder, ['rev-parse', 'HEAD^{commit}']).trim() !== commit) {
        git(folder, ['checkout', '--quiet', '--force', '--detach', commit]);
        git(folder, ['clean', '-fdq']);
    }
    verifyTarget({ folder, commit });
    if (indexedCommit(folder) === commit) return false;
    buildIndex(folder);
    const now = indexedCommit(folder);
    if (now !== commit) throw new WorkspaceError(`the code index is for ${now}, not for ${commit}`);
    verifyTarget({ folder, commit });
    return true;
}

/** Writes the files of `commit` into `dir`, then compares them with the commit. */
function writeTree(repo, commit, dir, only = null) {
    fs.mkdirSync(dir, { recursive: true });
    const index = `${dir}.index`;
    const env = { GIT_INDEX_FILE: index };
    git(repo, ['read-tree', commit], env);
    const paths = git(repo, ['ls-files', '-z'], env).split('\0').filter(Boolean).filter((f) => !only || only.test(f.split('/')[0]));
    for (let i = 0; i < paths.length; i += 500) {
        git(repo, ['checkout-index', '--force', `--prefix=${dir}/`, '--', ...paths.slice(i, i + 500)], env);
    }
    fs.rmSync(index, { force: true });
    for (const name of REMOVED_FROM_COPY) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    verifyTree({ repo, commit, dir, only });
}

/** Throws unless `dir` holds the files of `commit`, byte for byte, and nothing else. */
export function verifyTree({ repo, commit, dir, only = null }) {
    const index = `${dir}.verify`;
    try {
        const expected = new Map(git(repo, ['ls-tree', '-r', '-z', commit]).split('\0').filter(Boolean).map((l) => {
            const [meta, file] = l.split('\t');
            const [, type, id] = meta.split(' ');
            return [file, { type, id }];
        }).filter(([f, e]) => e.type === 'blob' && !REMOVED_FROM_COPY.includes(f.split('/')[0]) && (!only || only.test(f.split('/')[0]))));
        const found = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory())
            .map((e) => path.relative(dir, path.join(e.parentPath ?? e.path, e.name)).split(path.sep).join('/'));
        const extra = found.filter((f) => !expected.has(f));
        const lost = [...expected.keys()].filter((f) => !found.includes(f) && !fs.existsSync(path.join(dir, f)));
        if (extra.length || lost.length) throw new WorkspaceError(`the review folder does not match ${commit}: extra ${extra.slice(0, 3).join(', ') || 'none'}, missing ${lost.slice(0, 3).join(', ') || 'none'}`);
        if (!found.length) return;
        // --no-filters would report line-ending conversions as changes, so hash the way git stores them.
        const env = { GIT_INDEX_FILE: index };
        git(repo, ['read-tree', commit], env);
        const changed = git(repo, [`--work-tree=${dir}`, 'diff-files', '--name-only', '--diff-filter=M', '-z'], env).split('\0').filter(Boolean)
            .filter((f) => expected.has(f));
        const really = changed.filter((f) => execFileSync('git', ['-C', repo, ...SAFE, `--work-tree=${dir}`, 'hash-object', `--path=${f}`, path.join(dir, f)], { encoding: 'utf8' }).trim() !== expected.get(f).id);
        if (really.length) throw new WorkspaceError(`files in the review folder differ from ${commit}: ${really.slice(0, 5).join(', ')}`);
    } finally {
        fs.rmSync(index, { force: true });
    }
}

/**
 * Lays out one pull request in a new folder.
 * @param {{ repo: string, target: string, head: string, out: string }} options
 */
export function layOutPullRequest({ repo, target, head, out }) {
    requireSha(target, 'the target commit');
    requireSha(head, 'the head commit');
    if (fs.existsSync(out)) throw new WorkspaceError(`the review folder already exists: ${out}`);
    fs.mkdirSync(out, { recursive: true });
    const from = git(repo, ['merge-base', target, head]).trim();
    const all = git(repo, ['diff', '--name-only', '--no-renames', '-z', from, head]).split('\0').filter(Boolean);
    const files = all.filter((f) => !NOT_REVIEWED.test(f));
    const code = path.join(out, 'code');
    const projectDocs = path.join(out, 'docs-of-target-branch');
    writeTree(repo, head, code);
    writeTree(repo, target, projectDocs, PROJECT_DOCS);
    const diff = path.join(out, 'changes.diff');
    const noTools = ['--no-ext-diff', '--no-textconv', '--no-color'];
    const fileDiffs = files.map((f) => {
        const whole = git(repo, ['diff', ...noTools, '-W', from, head, '--', f]);
        const text = whole.length <= FULL_FUNCTION_LIMIT ? whole : git(repo, ['diff', ...noTools, '-U30', from, head, '--', f]);
        return { file: f, text, lines: text.split('\n').filter((l) => /^[+-](?!\+\+ |-- )/.test(l)).length };
    });
    fs.writeFileSync(diff, fileDiffs.map((d) => d.text).join('\n'));
    const history = path.join(out, 'history.txt');
    fs.writeFileSync(history, files.slice(0, 40).map((f) => `${f}\n${git(repo, ['log', '-6', '--date=short', '--format=  %h %ad %s', from, '--', f]) || '  (new file)\n'}`).join('\n'));
    return { out, fileDiffs, code, projectDocs, diff, history, from, files, notReviewed: all.filter((f) => !files.includes(f)) };
}

/**
 * How to start npx. On Windows it is a script that only a shell can start, so node runs its program. Both are
 * looked up on PATH: in the packaged fleet this process is not node. Folders that are not absolute are left out.
 */
export function npxCommand({ platform = process.platform, env = process.env, exists = fs.existsSync } = {}) {
    if (platform !== 'win32') return ['npx'];
    const list = env[Object.keys(env).find((k) => k.toUpperCase() === 'PATH')] ?? '';
    const folders = list.split(';').map((f) => f.trim().replace(/^"(.*)"$/, '$1')).filter((f) => /^(?:[a-z]:[\\/]|\\\\)/i.test(f));
    const find = (...name) => folders.map((f) => path.win32.join(f, ...name)).find((f) => exists(f));
    const found = [find('node.exe'), find('node_modules', 'npm', 'bin', 'npx-cli.js')];
    if (!found.every(Boolean)) throw new WorkspaceError('node and npm were not found on PATH; the code index needs them');
    return found;
}

/**
 * What merging would do today: a trial merge in git's object store. No branch and no work folder changes.
 * @returns {null | { behind: number, conflicts: string[], merged: string, targetChanges: string, targetCommits: string }}
 *   null when the pull request already contains the whole target branch
 */
export function layOutMerge({ repo, target, head, from, files, out }) {
    requireSha(target, 'the target commit');
    requireSha(head, 'the head commit');
    if (from === target) return null;
    let text;
    try {
        text = execFileSync('git', ['-C', repo, ...SAFE, 'merge-tree', '--write-tree', '--name-only', '-z', target, head], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
        if (err.status === 129) throw new WorkspaceError('the trial merge needs git 2.38 or newer');
        if (err.status !== 1) throw new WorkspaceError(`git merge-tree failed: ${String(err.stderr || err.message).trim().slice(0, 500)}`);
        text = err.stdout; // 1 means that there are conflicts
    }
    const [tree, ...rest] = text.split('\0');
    requireSha(tree, 'the trial merge');
    const conflicts = [...new Set(rest.slice(0, rest.indexOf('')))];
    const merged = path.join(out, 'merged');
    writeTree(repo, tree, merged);
    const targetChanges = path.join(out, 'target-changes.diff');
    fs.writeFileSync(targetChanges, files.length ? git(repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-U10', from, target, '--', ...files]) : '');
    const targetCommits = path.join(out, 'target-commits.txt');
    fs.writeFileSync(targetCommits, git(repo, ['log', '--name-status', '--date=short', '--format=%n%h %ad %s', `${from}..${target}`]));
    return { behind: Number(git(repo, ['rev-list', '--count', `${head}..${target}`])), conflicts, merged, targetChanges, targetCommits };
}

/** Lines of each file that a review comment can be attached to: added or context lines of the plain diff. */
export function commentableLines({ repo, from, head }) {
    const lines = {};
    let file = null;
    let n = 0;
    for (const l of git(repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-U3', from, head]).split('\n')) {
        const hunk = l.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
        if (l.startsWith('diff --git ')) { file = null; n = 0; }
        else if (!n && l.startsWith('+++ ')) { file = l.startsWith('+++ b/') ? l.slice(6).replace(/\t$/, '') : null; if (file) lines[file] = []; }
        else if (hunk) n = Number(hunk[1]);
        else if (n && file && (l.startsWith('+') || l.startsWith(' '))) lines[file].push(n++);
    }
    return lines;
}
