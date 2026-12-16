#!/usr/bin/env node
// SessionStart hook of the fleet-kb plugin. Node >= 18, no dependencies.
//
// Prints one hook JSON object whose additionalContext tells the session
//   1. its apra-fleet KB scope, resolved the way apra-fleet 0.4.6 resolves an
//      interactive (FULL) session's scope, or that kb_* calls will fail here;
//   2. short, versioned KB usage rules;
//   3. when this is an interim copy installed from a plugin marketplace and
//      apra-fleet has since installed its own built-in copy, one line asking the
//      user to remove the interim one (Claude Code loads only one plugin of a
//      given name, so the interim copy would otherwise keep shadowing it).
//
// The same files ship in both places; the hook tells the copies apart by where
// it runs from. apra-fleet builds that ship the built-in copy also send the
// rules to every interactive session as MCP server instructions, generated from
// serverInstructions() below; when such a build is installed the hook prints the
// scope (and the notice) only, so the rules never appear twice.
//
// It makes no network call, reads no fleet config or secret, and never prints a
// raw remote URL (only the normalised `host/path`, which carries no credentials).
// It always exits 0: on any failure it prints nothing, so it can never block or
// slow a session by more than two short git calls.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const PLUGIN_VERSION = '0.1.0';
// Bump whenever the rule wording changes, so observed behaviour maps to one wording.
export const RULES_VERSION = 1;
export const MAX_CHARS = 2200;
export const GIT_TIMEOUT_MS = 1500;

// ---------------------------------------------------------------------------
// Repository identity: a port of normaliseRepositoryRemote and its helpers from
// apra-fleet v0.4.6, src/services/knowledge/repository-header.ts:69-180. It is
// the value fleet sends as X-Repository, so the scope line names the repository
// exactly as fleet will. Keep it in step with fleet; tests/ pin fleet's own cases.
// ---------------------------------------------------------------------------
const AZURE_HOST = 'dev.azure.com';
const VISUALSTUDIO_SUFFIX = '.visualstudio.com';
const URL_SCHEMES = new Set(['http', 'https', 'ssh', 'git', 'git+ssh', 'ssh+git']);
const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[0-9a-f:.]+\])$/;
const MAX_REPOSITORY_LENGTH = 512;

export function normaliseRepositoryRemote(remoteUrl) {
  const raw = String(remoteUrl).trim();
  if (!raw || raw.includes('\\')) return undefined;

  let hostPart;
  let pathPart;
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/.exec(raw);
  if (scheme) {
    if (!URL_SCHEMES.has(scheme[1].toLowerCase())) return undefined;
    const rest = scheme[2];
    const slash = rest.indexOf('/');
    const authority = slash < 0 ? rest : rest.slice(0, slash);
    pathPart = slash < 0 ? '' : rest.slice(slash + 1);
    hostPart = authority.slice(authority.lastIndexOf('@') + 1).replace(/:\d*$/, '');
  } else {
    // scp-like [user@]host:path; a one-letter host is a Windows drive.
    const scp = /^(?:[^@/]*@)?([^@/:]+):(.*)$/.exec(raw);
    if (!scp || scp[1].length < 2) return undefined;
    hostPart = scp[1];
    pathPart = scp[2];
  }

  // An '@' left in the path means credentials were misread as the host.
  if (pathPart.includes('@')) return undefined;
  pathPart = pathPart.replace(/[?#].*$/, '');
  const host = hostPart.toLowerCase();
  const repoPath = pathPart
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  if (!repoPath || !HOSTNAME.test(host)) return undefined;

  const value = canonicaliseAzure(percentEncode(`${host}/${repoPath}`));
  return isValidRepositoryValue(value) ? value : undefined;
}

function isValidRepositoryValue(value) {
  if (value.length === 0 || value.length > MAX_REPOSITORY_LENGTH) return false;
  if (!/^[!-~]+$/.test(value) || value.includes('://')) return false;
  const at = value.indexOf('@');
  const slash = value.indexOf('/');
  return slash > 0 && (at < 0 || slash < at);
}

function percentEncode(value) {
  let out = '';
  for (const ch of value) {
    out += /^[!-~]$/.test(ch)
      ? ch
      : Array.from(Buffer.from(ch, 'utf8'), (b) => `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join('');
  }
  return out;
}

const eq = (a, b) => a.toLowerCase() === b.toLowerCase();
const azureKey = (org, project, repo) => `${AZURE_HOST}/${org.toLowerCase()}/${project}/_git/${repo}`;

function canonicaliseAzure(value) {
  const segments = value.split('/');
  if (segments.some((s) => s.length === 0)) return value;
  const host = segments[0];
  if ((host === 'ssh.dev.azure.com' || host === 'vs-ssh.visualstudio.com')
    && segments.length === 5 && eq(segments[1], 'v3')) {
    return azureKey(segments[2], segments[3], segments[4]);
  }
  if (host === AZURE_HOST && segments.length === 5 && eq(segments[3], '_git')) {
    return azureKey(segments[1], segments[2], segments[4]);
  }
  if (host.endsWith(VISUALSTUDIO_SUFFIX) && host.length > VISUALSTUDIO_SUFFIX.length) {
    const org = host.slice(0, -VISUALSTUDIO_SUFFIX.length);
    if (segments.length === 4 && eq(segments[2], '_git')) return azureKey(org, segments[1], segments[3]);
    if (segments.length === 5 && eq(segments[1], 'DefaultCollection') && eq(segments[3], '_git')) {
      return azureKey(org, segments[2], segments[4]);
    }
  }
  return value;
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

// On Windows a bare 'git' is looked up in the spawn's cwd before PATH, and the
// cwd here is a repository the user opened, which could hold a planted git.exe.
// Like fleet (src/os/git-executable.ts), take git only from absolute PATH entries.
export function findGit(env = process.env, platform = process.platform) {
  if (platform !== 'win32') return 'git';
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path');
  const entries = (key ? env[key] : '') || '';
  for (let dir of entries.split(';')) {
    dir = dir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir || !path.isAbsolute(dir)) continue;
    for (const ext of ['.exe', '.com']) {
      const candidate = path.join(dir, `git${ext}`);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch { /* next */ }
    }
  }
  return undefined;
}

/**
 * Run git in `folder`. Returns {ok, out} when git ran (ok false: git exited
 * non-zero, e.g. "not a git repository"), or {ok: false, unavailable: true}
 * when git could not run or timed out, so the caller can tell "no answer" from
 * "the answer is no".
 */
export function runGit(gitPath, folder, args, { ceiling = false, timeoutMs = GIT_TIMEOUT_MS } = {}) {
  if (!gitPath) return { ok: false, unavailable: true };
  // Same ceiling rule as fleet's gitOut (kb-self.ts:98-110): the folder itself
  // must be the repository, never a checkout it merely sits inside.
  const env = ceiling ? { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(folder) } : process.env;
  try {
    const out = execFileSync(gitPath, args, {
      cwd: folder, env, encoding: 'utf8', timeout: timeoutMs, windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return { ok: true, out: String(out).trim() };
  } catch (err) {
    const ranAndFailed = typeof err?.status === 'number' && !err.signal && err.code !== 'ETIMEDOUT';
    return ranAndFailed ? { ok: false } : { ok: false, unavailable: true };
  }
}

// ---------------------------------------------------------------------------
// Scope: mirrors apra-fleet v0.4.6 src/services/knowledge/kb-self.ts for a FULL
// session whose client offers one root (the folder Claude Code was opened in):
// rootRepoTopLevel (:198, no ceiling), then hasOriginRemote / validateSelfFolder
// (:137-152, :186, with the ceiling). Results:
//   {kind: 'repo', folder, repository}  repository undefined when the origin is
//                                       not a network remote (fleet sends no
//                                       X-Repository then)
//   {kind: 'not-a-repo', folder}        fleet: E-SELF-NOT-A-REPO
//   {kind: 'no-remote', folder}         fleet: E-SELF-NO-REMOTE
//   {kind: 'unknown'}                   folder missing, git missing or slow
// ---------------------------------------------------------------------------
export function resolveScope(dir, git) {
  let isDir = false;
  try { isDir = !!dir && fs.statSync(dir).isDirectory(); } catch { isDir = false; }
  if (!isDir) return { kind: 'unknown' };

  const top = git(dir, ['rev-parse', '--show-toplevel'], { ceiling: false });
  if (top.unavailable) return { kind: 'unknown' };
  if (!top.ok || !top.out) return { kind: 'not-a-repo', folder: dir };
  let folder = path.resolve(top.out);
  try {
    if (fs.realpathSync.native(dir) === fs.realpathSync.native(top.out)) folder = dir;
  } catch { /* keep git's answer */ }

  const origin = git(folder, ['remote', 'get-url', 'origin'], { ceiling: true });
  if (origin.unavailable) return { kind: 'unknown' };
  if (!origin.ok || !origin.out) return { kind: 'no-remote', folder };
  return { kind: 'repo', folder, repository: normaliseRepositoryRemote(origin.out) };
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------
const HEADER = `[fleet-kb rules v${RULES_VERSION} | plugin ${PLUGIN_VERSION}] apra-fleet knowledge bank (kb_* tools). Ignore this block if this session has no mcp__apra-fleet__kb_* tools.`;

/**
 * The usage rules, shared by this hook and apra-fleet's MCP server instructions.
 * `instructionsFile` and `skill` name what the reader has; the rest is the same text.
 * `core` is never dropped; `optional` is dropped from the end to fit a cap.
 */
export function kbRules({ instructionsFile = "the user's CLAUDE.md", skill = 'the /fleet-kb:kb skill' } = {}) {
  return {
    core: [
      `1. If your prompt or ${instructionsFile} gives its own KB procedure, follow it instead of these rules.`,
  '2. Recall: at the start of a code task (not trivial edits), before exploring, call kb_query on the topic once with confidence ["CONFIRMED","INFERRED"] and limit 5. Query again only when stuck or surprised. Name the entries you used. Treat an INFERRED entry as a lead to check in the code, not as a fact.',
      '3. Capture only when you were misled, or found a cross-file trap that will mislead the next developer and you know the fix; or a rule several files follow that nothing enforces. Self-check: would one minute in any single cited file reveal it? Yes: no capture. No: kb_query the claim itself (a new query, even if you queried the topic), then kb_capture if absent: symptom, cause, fix; one claim per entry; source_files = 3-6 committed and pushed files showing it; symbols = the functions or classes it is about. No status, plans, guesses, secrets or personal data. Never pass scope "global" to share an entry; global entries stay on this machine. Correcting an entry is not a capture. Read-only tasks still capture.',
    ],
    optional: [
      '4. If a capture is refused, report the refusal as it is. Do not push, drop cited files or reword the entry to get it admitted.',
      '5. If an entry you used proves wrong against the code, kb_feedback it with its id and what the code actually does; if that answers E-KB-HTTP-UNSUPPORTED, tell the user the id and the correction instead. Never flag an entry just because it is incomplete.',
      '6. Never call kb_promote. Trust is raised by review, not by the session that wrote or used the entry.',
      `More detail and error help: ${skill}.`,
    ],
    shortened: `(rules shortened to fit; ${skill} has all of them)`,
  };
}

/** Head lines, then core rules, then as many optional rules as fit under `cap`. */
export function renderRules(head, rules, cap) {
  const optional = [...rules.optional];
  let text = [...head, ...rules.core, ...optional].join('\n');
  while (text.length > cap && optional.length > 0) {
    optional.pop();
    text = [...head, ...rules.core, ...optional, rules.shortened].join('\n');
  }
  return fit(text, cap);
}

// ---------------------------------------------------------------------------
// MCP server instructions: what apra-fleet sends to interactive sessions of
// every client. Provider-neutral; it carries no scope (the server learns that
// per call) and stays under SERVER_INSTRUCTIONS_MAX characters.
// ---------------------------------------------------------------------------
export const SERVER_INSTRUCTIONS_MAX = 2000;
export const SERVER_INSTRUCTIONS_RULES = kbRules({
  instructionsFile: "the user's own agent instructions file",
  skill: 'the fleet-kb skill',
});
const SERVER_HEAD = [
  `[apra-fleet KB rules v${RULES_VERSION}] For the apra-fleet kb_* tools; ignore if this session has none.`,
  'KB scope: the git repository (with origin) the session was opened in; cd does not change it. Elsewhere kb_* calls fail (E-SELF-NOT-A-REPO, E-SELF-NO-REMOTE): skip them; never git init or add a remote to fix that.',
];

export function serverInstructions(cap = SERVER_INSTRUCTIONS_MAX) {
  return renderRules(SERVER_HEAD, SERVER_INSTRUCTIONS_RULES, cap);
}

const HOOK_RULES = kbRules();

/** Who the scope lines tell the user to open, per client the hook runs in. */
export const CLIENTS = {
  claude: { opener: 'Claude Code', several: ' (claude agents runs several side by side)' },
  agy: { opener: 'the agent CLI', several: '' },
};

export function scopeLines(scope, client = CLIENTS.claude) {
  const where = (f) => f.replace(/\\/g, '/');
  switch (scope.kind) {
    case 'repo':
      return [scope.repository
        ? `KB scope for this session: ${scope.repository} (repository folder ${where(scope.folder)}). It is fixed for the session: cd does not change it.`
        : `KB scope for this session: the repository at ${where(scope.folder)}. Its origin is not a network remote, so a remote HTTP KB provider gets no repository identity for it; a local KB works. It is fixed for the session: cd does not change it.`];
    case 'not-a-repo':
      return [`KB scope: none. This folder (${where(scope.folder)}) is not inside a git repository, so every kb_* call in this session will fail with E-SELF-NOT-A-REPO. Do not call kb_* tools, and do not run git init to get past it. If the user asks about the knowledge bank, tell them to open ${client.opener} inside the repository: one session per repository${client.several}.`];
    case 'no-remote':
      return [`KB scope: none. The repository at ${where(scope.folder)} has no origin remote, so every kb_* call in this session will fail with E-SELF-NO-REMOTE. Do not call kb_* tools, and do not add a remote to get past it. Code tools still work. If the user asks about the knowledge bank, tell them to open ${client.opener} inside a repository that has an origin remote.`];
    default:
      return [];
  }
}

/**
 * The additionalContext text, at most `cap` characters, or '' when there is
 * nothing worth saying. mode: 'full' (default) or 'scope-only'.
 */
export function renderContext(scope, { mode = 'full', cap = MAX_CHARS, notice, client } = {}) {
  const scopePart = scopeLines(scope, client);
  if (scopePart.length === 0) return '';
  // Rules are only useful when kb_* calls can succeed.
  const rulesApply = scope.kind === 'repo' && mode !== 'scope-only';
  const head = [HEADER, ...scopePart, ...(notice ? [notice] : [])];
  if (!rulesApply) return fit(head.join('\n'), cap);
  return renderRules(head, HOOK_RULES, cap);
}

// Last resort for an extreme folder path: cut at a line boundary under the cap.
function fit(text, cap) {
  if (text.length <= cap) return text;
  const cut = text.slice(0, cap);
  const nl = cut.lastIndexOf('\n');
  return nl > 0 ? cut.slice(0, nl) : cut;
}

// ---------------------------------------------------------------------------
// Hook entry
// ---------------------------------------------------------------------------
export function hookMode(env) {
  if (/^off$/i.test(env.APRA_FLEET_KB_RULES || '')) return 'off';
  const v = String(env.FLEET_KB_HOOK || '').trim().toLowerCase();
  if (['off', '0', 'false', 'no'].includes(v)) return 'off';
  if (v === 'scope-only') return 'scope-only';
  return 'full';
}

function fleetDataDir(env) {
  return env.APRA_FLEET_DATA_DIR || path.join(os.homedir(), '.apra-fleet', 'data');
}

// apra-fleet installs the plugins it ships into a local folder marketplace named
// apra-fleet-local under <home>/.apra-fleet/claude-plugins (always the home
// folder: apra-fleet has no override for it).
export const BUILTIN_MARKETPLACE = 'apra-fleet-local';
export const INTERIM_ID = 'fleet-kb@apra';
export const INTERIM_NOTICE = 'Tell the user once: apra-fleet now installs fleet-kb itself, but this interim copy (' +
  INTERIM_ID + ') is still installed and takes its place. Remove it with: claude plugin uninstall ' + INTERIM_ID;

export function builtinPluginsDir(home = os.homedir()) {
  return path.join(home, '.apra-fleet', 'claude-plugins');
}

function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

/** True when this plugin copy is the one apra-fleet installed (read in place or from Claude's cache). */
export function isBuiltinCopy(pluginRoot, home = os.homedir()) {
  const root = path.resolve(pluginRoot);
  return isInside(root, builtinPluginsDir(home)) ||
    root.split(/[\\/]+/).some((part) => part.toLowerCase() === BUILTIN_MARKETPLACE);
}

/** True when apra-fleet's local marketplace holds fleet-kb. Two local reads, no network. */
export function builtinInstalled(home = os.homedir()) {
  try {
    const dir = builtinPluginsDir(home);
    if (!fs.existsSync(path.join(dir, 'fleet-kb', '.claude-plugin', 'plugin.json'))) return false;
    const market = JSON.parse(fs.readFileSync(path.join(dir, '.claude-plugin', 'marketplace.json'), 'utf8'));
    return market?.name === BUILTIN_MARKETPLACE && Array.isArray(market.plugins) &&
      market.plugins.some((p) => p?.name === 'fleet-kb');
  } catch {
    return false;
  }
}

/**
 * True when the apra-fleet build installed here sends the rules as MCP server
 * instructions: it is the build that ships the built-in copy.
 */
export function serverSendsRules(pluginRoot, home = os.homedir()) {
  return isBuiltinCopy(pluginRoot, home) || builtinInstalled(home);
}

/** The interim-copy line, or undefined when this is the built-in copy or there is none. */
export function interimNotice(pluginRoot, home = os.homedir()) {
  return !isBuiltinCopy(pluginRoot, home) && builtinInstalled(home) ? INTERIM_NOTICE : undefined;
}

const OWN_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/**
 * The hook's stdout for one invocation ('' for nothing). Pure apart from git and
 * a few local file checks; `deps` (git, gitPath, pluginRoot, home) replace them in tests.
 * `format` 'agy': run by apra-fleet as an Antigravity CLI SessionStart hook
 * (input `cwd`, output `injectSteps`). apra-fleet installs it only on builds
 * that send the rules as server instructions, so it says the scope only.
 */
export function buildOutput(input, env = process.env, deps = {}, format = 'claude') {
  const mode = hookMode(env);
  if (mode === 'off') return '';
  // No fleet data dir on this machine: no local fleet server, so no kb_* scope.
  if (!fs.existsSync(fleetDataDir(env))) return '';
  if (format === 'agy') {
    const dir = (typeof input?.cwd === 'string' && input.cwd) ||
      (Array.isArray(input?.workspacePaths) && typeof input.workspacePaths[0] === 'string' && input.workspacePaths[0]) || process.cwd();
    const gitPath = deps.gitPath !== undefined ? deps.gitPath : findGit(env);
    const git = deps.git || ((folder, args, opts) => runGit(gitPath, folder, args, opts));
    const context = renderContext(resolveScope(dir, git), { mode: 'scope-only', client: CLIENTS.agy });
    return context ? JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: context } }] }) : '';
  }

  // CLAUDE_PROJECT_DIR is the folder the session was opened in, which is what
  // Claude Code offers fleet as its MCP root; the hook's cwd can drift after a cd.
  const dir = env.CLAUDE_PROJECT_DIR || (typeof input?.cwd === 'string' ? input.cwd : '') || process.cwd();
  const gitPath = deps.gitPath !== undefined ? deps.gitPath : findGit(env);
  const git = deps.git || ((folder, args, opts) => runGit(gitPath, folder, args, opts));
  const pluginRoot = deps.pluginRoot || env.CLAUDE_PLUGIN_ROOT || OWN_ROOT;
  const home = deps.home || os.homedir();
  const notice = interimNotice(pluginRoot, home);
  // The server already sent the rules: say only the scope, never the rules twice.
  const effective = mode === 'full' && serverSendsRules(pluginRoot, home) ? 'scope-only' : mode;
  const context = renderContext(resolveScope(dir, git), { mode: effective, notice });
  if (!context) return '';
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context } });
}

function readStdin() {
  try {
    if (process.stdin.isTTY) return {};
    const raw = fs.readFileSync(0, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function main() {
  try {
    const format = process.argv.includes('--format=agy') ? 'agy' : 'claude';
    const out = buildOutput(readStdin(), process.env, {}, format);
    if (out) process.stdout.write(out + '\n');
  } catch {
    // Never block or disturb a session.
  }
  process.exitCode = 0;
}

// Run as a script, also through a symlink or junction (Node resolves the main
// module to its real path, argv[1] keeps the link), but not when imported.
const realPath = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
if (process.argv[1] && samePath(realPath(process.argv[1]), realPath(fileURLToPath(import.meta.url)))) main();
