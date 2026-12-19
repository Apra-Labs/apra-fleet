#!/usr/bin/env node
// Safety gate for main-guard.yml's autofix output. The agent never holds a
// token that can push; it hands over a git patch and a report. The publish job
// applies the patch with `git am` to a fresh checkout of the failing sha and
// pushes ONLY if the APPLIED result passes validateApplied(): the decision is
// made from what git applied (raw/numstat output with -z and --no-renames),
// never from the patch text, which git interprets differently (rename/copy
// headers, ---/+++ paths, quoted or CRLF paths, mode lines). Agent text is
// posted only after scanText() and sanitizeText(). The secret scan is
// best-effort (known token shapes); the boundaries are the path, mode and
// size rules and the agent holding no write token. Pure functions plus a thin
// git wrapper, tested in tests/main-guard-validate.test.ts.
//
// The publish job runs this file from the default branch. The agent job uses
// it only for a best-effort secret scan before upload (its copy there sits on
// the agent's machine and is not trusted).
//
// Usage:
//   node main-guard-validate.mjs applied <base sha>   (in the repo) exit 0 when publishable
//   node main-guard-validate.mjs text <file>          exit 0 when no secret found
//   node main-guard-validate.mjs sanitize <file>      print defused, capped text
//   node main-guard-validate.mjs proposal <base sha>  (in the repo) print the applied
//     change as a fenced diff for a human when it changes ONLY files under
//     .github/workflows/ (which the App can never push) and nothing else is
//     wrong with it; exit 3 otherwise (a plain needs-human refusal)
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const MAX_FILES = 20;
export const MAX_CHANGED_LINES = 600;
export const MAX_TEXT_CHARS = 20000;
export const MAX_TEXT_LINES = 400;

/**
 * Paths the agent may never change: CI/workflows and this gate, repo
 * metadata, release notes, the instruction files agents follow, and repo
 * config that runs code when someone opens or installs a checkout.
 */
const FORBIDDEN_PATH = [
  /^\.github(\/|$)/i, /(^|\/)\.git(\/|$)/i, /^scripts\/ci(\/|$)/i,
  /^CHANGELOG\.md$/i, /^\.gitmodules$/i, /(^|\/)CODEOWNERS$/i, /(^|\/)\.gitattributes$/i, /^\.lfsconfig$/i,
  /^(CLAUDE|AGENTS|AGY)\.md$/i, /^\.claude(\/|$)/i, /^\.mcp\.json$/i,
  /^\.husky(\/|$)/i, /^scripts\/(test-lanes|run-all-tests)\.mjs$/i, /(^|\/)\.npmrc$/i, /^\.vscode(\/|$)/i, /^\.devcontainer(\/|$)/i,
];

/** Paths whose change is allowed but called out in the PR (dependencies, build, test and release scripts). */
const NOTEWORTHY_PATH = [/(^|\/)package(-lock)?\.json$/i, /^scripts\//i, /(^|\/)(tsconfig[^/]*|vitest\.config\.[^/]+)$/i];

/** Workflow files: refused like the rest of .github/, but handed to a human as a proposal. */
export const WORKFLOW_PATH = /^\.github\/workflows\//i;

/** Credential shapes that must never reach a pushed commit or a posted comment. */
export const SECRET_PATTERNS = [
  { name: 'Anthropic key or OAuth token', re: /sk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}/ },
  { name: 'GitHub fine-grained token', re: /\bgithub_pat_[A-Za-z0-9_]{30,}/ },
  { name: 'private key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'AWS access key id', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { name: 'Bitbucket or Atlassian token', re: /\bATATT[A-Za-z0-9_=-]{20,}/ },
];

/** Names of the secret patterns found in text (empty when clean). */
export function scanText(text) {
  return SECRET_PATTERNS.filter((p) => p.re.test(String(text ?? ''))).map((p) => p.name);
}

/**
 * Makes agent-written text safe to post: caps its size, defuses @mentions
 * ("@user" -> "@ user") and GitHub closing keywords ("Fixes #12" ->
 * "Fixes # 12"), so it can neither ping people nor close issues on merge.
 */
export function sanitizeText(text) {
  let s = String(text ?? '').replace(/\r/g, '');
  s = s.split('\n').slice(0, MAX_TEXT_LINES).join('\n').slice(0, MAX_TEXT_CHARS);
  // HTML entities and comments could re-form a mention or reference once rendered.
  s = s.replace(/&(?=#|[a-z][a-z0-9]*;)/gi, '&amp;').replace(/<!--/g, '&lt;!--');
  s = s.replace(/@(?=[A-Za-z0-9_-])/g, '@ ');
  s = s.replace(/\b(close[sd]?|fix(e[sd])?|resolve[sd]?)(\s*:?\s*)GH-(?=\d)/gi, '$1$3GH- ');
  s = s.replace(/\b(close[sd]?|fix(e[sd])?|resolve[sd]?)(\s*:?\s*)([\w.-]+\/[\w.-]+)?#(?=\d)/gi, '$1$3$4# ');
  s = s.replace(/\b(close[sd]?|fix(e[sd])?|resolve[sd]?)(\s*:?\s*)(https?:\/\/\S+\/(issues|pull)\/\d+)/gi, '$1$3<$4>');
  return s;
}

/** Why a repository-relative path may not be changed, or null. */
export function pathProblem(p) {
  if (!p || p.startsWith('/') || p.split('/').includes('..')) return `path escapes the repository: ${p}`;
  if (/[^\x20-\x7E]/.test(p)) return `non-ASCII or control character in path: ${JSON.stringify(p)}`;
  if (FORBIDDEN_PATH.some((re) => re.test(p))) return `forbidden path: ${p}`;
  return null;
}

/** Parses `git diff --raw -z --no-renames` output. */
export function parseRaw(raw) {
  const parts = String(raw ?? '').split('\0');
  const entries = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i].replace(/^\n/, '');
    if (!meta) break;
    const m = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/.exec(meta);
    if (!m) { entries.push({ bad: meta }); continue; }
    entries.push({ oldMode: m[1], newMode: m[2], status: m[3], path: parts[i + 1] });
  }
  return entries;
}

/** Parses `git diff --numstat -z --no-renames` output. */
export function parseNumstat(numstat) {
  return String(numstat ?? '')
    .split('\0')
    .filter((r) => r.trim())
    .map((r) => {
      const [added, deleted, ...rest] = r.replace(/^\n/, '').split('\t');
      return { added, deleted, path: rest.join('\t'), binary: added === '-' || deleted === '-' };
    });
}

/**
 * The added lines of a unified diff. Stateful: only lines inside a hunk
 * (after an @@ header, reset by the next file header) count, so an added
 * line that itself starts with "++" is still seen, and "+++ b/path" file
 * headers are not.
 */
export function addedLines(diffText) {
  const out = [];
  let inHunk = false;
  for (const line of String(diffText ?? '').split('\n')) {
    if (line.startsWith('diff --git ')) { inHunk = false; continue; }
    if (line.startsWith('@@')) { inHunk = true; continue; }
    if (inHunk && line.startsWith('+')) out.push(line.slice(1));
  }
  return out;
}

/**
 * Validates commits as git applied them on top of the base sha.
 * @param {{raw: string, numstat: string, diffText: string, messages: string, commits: number, merges: number}} g
 * @param {{maxFiles?: number, maxChangedLines?: number}} [limits]
 * @returns {{ok: boolean, reasons: string[], warnings: string[], files: string[], changedLines: number, workflowFiles: string[]}}
 */
export function validateApplied(g, limits = {}) {
  const maxFiles = limits.maxFiles ?? MAX_FILES;
  const maxChangedLines = limits.maxChangedLines ?? MAX_CHANGED_LINES;
  const reasons = [];
  if (!(g.commits >= 1)) reasons.push('no commit on top of the failing sha');
  if (g.merges > 0) reasons.push('merge commits are not allowed');

  const entries = parseRaw(g.raw);
  const files = [];
  for (const e of entries) {
    if (e.bad !== undefined) { reasons.push(`unreadable change record: ${e.bad}`); continue; }
    files.push(e.path);
    const problem = pathProblem(e.path);
    if (problem) reasons.push(problem);
    if (e.status !== 'A' && e.status !== 'M' && e.status !== 'D') reasons.push(`unsupported change type ${e.status}: ${e.path}`);
    if (e.status === 'A' && e.newMode !== '100644') reasons.push(`new file with mode ${e.newMode}: ${e.path}`);
    if (e.status === 'M' && e.oldMode !== e.newMode) reasons.push(`mode change ${e.oldMode} -> ${e.newMode}: ${e.path}`);
    if (e.status === 'M' && e.newMode !== '100644' && e.newMode !== '100755') reasons.push(`modifies a link or submodule: ${e.path}`);
    if (e.status === 'D' && e.oldMode !== '100644' && e.oldMode !== '100755') reasons.push(`deletes a link or submodule: ${e.path}`);
  }
  if (entries.length === 0 && g.commits >= 1) reasons.push('the commits change no file');
  if (files.length > maxFiles) reasons.push(`too many files: ${files.length} > ${maxFiles}`);

  let changedLines = 0;
  for (const n of parseNumstat(g.numstat)) {
    if (n.binary) reasons.push(`binary file: ${n.path}`);
    else changedLines += Number(n.added) + Number(n.deleted);
  }
  if (changedLines > maxChangedLines) reasons.push(`too many changed lines: ${changedLines} > ${maxChangedLines}`);

  const added = addedLines(g.diffText);
  if (added.some((l) => /[^\x00-\x7F]/.test(l))) reasons.push('non-ASCII characters in added lines (CLAUDE.md: ASCII only)');
  for (const name of scanText(added.join('\n'))) reasons.push(`possible secret in the change: ${name}`);
  for (const name of scanText(g.messages)) reasons.push(`possible secret in a commit message: ${name}`);
  const warnings = files.filter((f) => NOTEWORTHY_PATH.some((re) => re.test(f))).map((f) => `changes ${f} (dependencies, build, test or release configuration): review it closely`);
  const workflowFiles = files.filter((f) => WORKFLOW_PATH.test(f));
  return { ok: reasons.length === 0, reasons: [...new Set(reasons)], warnings, files, changedLines, workflowFiles };
}

/**
 * True when the gate refused a change ONLY because it edits workflow files:
 * every changed file is under .github/workflows/ and every refusal reason is
 * the forbidden-path reason for one of them. A change that mixes in anything
 * else (code, other .github/ files, the gate, oversize or binary content) is
 * never offered to a human as "apply it yourself".
 * @param {{files: string[], reasons: string[]}} r a validateApplied() result
 */
export function workflowOnly(r) {
  const files = r?.files ?? [];
  if (files.length === 0 || !files.every((f) => WORKFLOW_PATH.test(f))) return false;
  return (r.reasons ?? []).every((x) => x.startsWith('forbidden path: ') && WORKFLOW_PATH.test(x.slice('forbidden path: '.length)));
}

/**
 * The applied change as a markdown diff block for a human to apply by hand,
 * or null unless workflowOnly(). Capped; withheld entirely when it looks like
 * it holds a credential. The fence is longer than any backtick run in the
 * diff, so the diff cannot close it, and code blocks neither render HTML nor
 * ping @mentions, so the diff text is posted verbatim.
 * @param {string} diffText
 * @param {{files: string[], reasons: string[], workflowFiles: string[]}} r a validateApplied() result
 * @returns {string|null}
 */
export function workflowProposal(diffText, r) {
  if (!workflowOnly(r)) return null;
  const workflowFiles = r.workflowFiles;
  let d = String(diffText ?? '').replace(/\r/g, '');
  const list = workflowFiles.map((f) => `\`${f.replace(/`/g, '')}\``).join(', ');
  const head = `Workflow file(s) changed: ${list}`;
  if (scanText(d).length > 0) return `${head}\n\n(the diff is withheld: it looks like it contains a credential)\n`;
  let note = '';
  const lines = d.split('\n');
  if (d.length > MAX_TEXT_CHARS || lines.length > MAX_TEXT_LINES) {
    d = lines.slice(0, MAX_TEXT_LINES).join('\n').slice(0, MAX_TEXT_CHARS);
    note = '\n(diff truncated; the full patch is in the run artifact)\n';
  }
  const longest = Math.max(0, ...(d.match(/`+/g) ?? []).map((r) => r.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${head}\n\n${fence}diff\n${d.replace(/\n$/, '')}\n${fence}\n${note}`;
}

/** Reads the applied change from git (cwd = the repository). */
export function readApplied(base, cwd = process.cwd()) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const range = `${base}..HEAD`;
  return {
    raw: git('diff', '--raw', '-z', '--no-renames', '--no-abbrev', base, 'HEAD'),
    numstat: git('diff', '--numstat', '-z', '--no-renames', base, 'HEAD'),
    diffText: git('diff', '--no-renames', '--no-color', '--no-ext-diff', base, 'HEAD'),
    messages: git('log', '--format=%B', range),
    commits: Number(git('rev-list', '--count', range).trim()),
    merges: Number(git('rev-list', '--merges', '--count', range).trim()),
  };
}

function main() {
  const [mode, arg] = process.argv.slice(2);
  if (mode === 'applied') {
    if (!/^[0-9a-f]{40}$/.test(String(arg))) { console.error('applied: need a full base sha'); process.exit(2); }
    const r = validateApplied(readApplied(arg));
    console.log(r.ok ? `[OK] ${r.files.length} file(s), ${r.changedLines} changed line(s)` : `[REFUSED] ${r.reasons.join('; ')}`);
    for (const w of r.warnings) console.log(`[WARN] ${w}`);
    process.exit(r.ok ? 0 : 1);
  } else if (mode === 'text') {
    const found = scanText(readFileSync(arg, 'utf8'));
    console.log(found.length ? `[REFUSED] possible secret: ${found.join(', ')}` : '[OK] no secret found');
    process.exit(found.length ? 1 : 0);
  } else if (mode === 'proposal') {
    if (!/^[0-9a-f]{40}$/.test(String(arg))) { console.error('proposal: need a full base sha'); process.exit(2); }
    const g = readApplied(arg);
    const out = workflowProposal(g.diffText, validateApplied(g));
    if (out === null) process.exit(3);
    process.stdout.write(out);
  } else if (mode === 'sanitize') {
    process.stdout.write(sanitizeText(readFileSync(arg, 'utf8')));
  } else {
    console.error('usage: main-guard-validate.mjs applied <base sha> | text <file> | sanitize <file> | proposal <base sha>');
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
