#!/usr/bin/env node
// SessionStart hook of the fleet-kb plugin. Node >= 18, no dependencies.
//
// Prints at most one hook JSON object. Its additionalContext is one of:
//   1. the session's apra-fleet KB scope, resolved the way apra-fleet 0.4.6
//      resolves an interactive (FULL) session's scope, or that kb_* calls will
//      fail here; then short, versioned KB usage rules when kb_* calls can work;
//   2. one line saying the running apra-fleet is older than 0.4.6, so no scope
//      line and no rules (the version gate);
//   3. one line saying apra-fleet's built-in copy is active and this one can go.
// It prints nothing in a non-interactive session (claude -p, the Agent SDK),
// which is how apra-fleet dispatches work, unless FLEET_KB_HEADLESS=on.
// The copy apra-fleet installs prints nothing on an install with no KB config.
// Run with --format=agy (Antigravity CLI) it prints the scope and the rules, and
// nothing in a session apra-fleet dispatched (DISPATCH_ENV below).
//
// The same files ship in the Apra Labs marketplace and in apra-fleet builds that
// install this plugin themselves; the hook tells the copies apart by where it
// runs from. On an install with a KB config (<data dir>/knowledge/config.json),
// those apra-fleet builds send the rules to interactive sessions as MCP server
// instructions, generated from serverInstructions() below, so the built-in copy
// prints the scope only. When the built-in copy is found and enabled in Claude
// Code's user settings, the marketplace copy then prints only the notice (3);
// when its files are there but it is not enabled, the scope only. Without a KB
// config the server sends no rules, so the marketplace copy prints them itself.
// A running server that sends the rules also says so in server.json
// (sendsKbRules), for when the built-in copy was never laid out. While the file
// <data dir>/knowledge/usage-rules-off exists, neither the server nor this hook
// gives the rules.
//
// It makes no network call, reads no fleet config or secret (only the fleet
// server's server.json and the enabledPlugins of Claude Code's settings.json;
// of the KB config and usage-rules-off it checks only that the file exists),
// and never prints a raw remote URL (only the normalised `host/path`, which
// carries no credentials). It always exits 0 and prints nothing on any failure.
// In a folder that is no repository it may look for one, one or two folders below,
// at most 300 folders, and starts no further read after 0.3 s. A single read that
// hangs (a dead network drive) cannot be cut short: the client's hook timeout then
// ends the hook, which has printed nothing (10 s in Claude Code, from hooks.json).
// It waits at most 2 s for stdin and runs at most two git calls of 1.5 s each,
// under that timeout.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const PLUGIN_VERSION = '0.1.1';
// Bump whenever the rule wording changes, so observed behaviour maps to one wording.
export const RULES_VERSION = 2;
export const MAX_CHARS = 2200;
export const GIT_TIMEOUT_MS = 1500;
export const STDIN_TIMEOUT_MS = 2000;
export const MIN_FLEET_VERSION = [0, 4, 6];
export const INSTALL_URL = 'https://github.com/Apra-Labs/apra-fleet/blob/main/docs/install.md';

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

export const REPO_SEARCH = { maxFolders: 300, maxMs: 300 };

/**
 * False only when no repository was found one or two folders below `dir`. True
 * when one was, and also when the search hit a limit: then it is not known.
 * The clock is checked before every read, so only one read can overrun it.
 * Links are not followed (fleet refuses one that leaves the opened folder).
 */
export function mayHoldRepository(dir, { maxFolders, maxMs } = REPO_SEARCH) {
  const deadline = Date.now() + maxMs;
  const queue = [{ folder: dir, depth: 0 }];
  let seen = 0;
  for (let at = 0; at < queue.length; at++) {
    if (Date.now() > deadline) return true;
    const { folder, depth } = queue[at];
    let entries;
    try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === 'node_modules') continue;
      if (++seen > maxFolders || Date.now() > deadline) return true;
      const child = path.join(folder, entry.name);
      if (fs.existsSync(path.join(child, '.git'))) return true;
      if (depth === 0) queue.push({ folder: child, depth: 1 });
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------
const header = (what, client) => `[${what} | plugin ${PLUGIN_VERSION} | needs apra-fleet 0.4.6+] apra-fleet knowledge bank (kb_* tools). ${client.tools}`;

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
      '3. Capture only when you were misled, or found a cross-file trap that will mislead the next developer and you know the fix; or a rule several files follow that nothing enforces. Self-check: would one minute in any single cited file reveal it? Yes: no capture. No: kb_query the claim itself (a new query, even if you queried the topic), then kb_capture if absent: symptom, cause, fix; one claim per entry; source_files = 3-6 committed and pushed files showing it; symbols = the functions or classes it is about. No status, plans, guesses, secrets or personal data. Never pass scope "global" to share an entry; global entries stay on this machine. Correcting an entry is not a capture.',
    ],
    optional: [
      '4. If a capture is refused, report the refusal as it is. Do not push, drop cited files or reword the entry to get it admitted.',
      '5. If an entry you used proves wrong against the code, kb_feedback it with its id and what the code actually does; if that answers E-KB-HTTP-UNSUPPORTED, tell the user the id and the correction instead. Never flag an entry just because it is incomplete.',
      "6. Never call kb_promote yourself; trust is raised by review. This does not change any promotions your task's own instructions ask you to list.",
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
  'KB scope: the git repository (with origin) the session was opened in; cd does not change it. In a folder of repositories, pass repo_folder on each call. Else kb_* calls fail (E-SELF-*): skip; never git init or add a remote.',
];

export function serverInstructions(cap = SERVER_INSTRUCTIONS_MAX) {
  return renderRules(SERVER_HEAD, SERVER_INSTRUCTIONS_RULES, cap);
}

const HOOK_RULES = kbRules();

/**
 * Per client the hook runs in: who the scope lines tell the user to open, how
 * the session finds the kb_* tools (agy lists no MCP tool up front; it calls
 * them by server and tool name), and the rules in words that fit it.
 */
export const CLIENTS = {
  claude: { opener: 'Claude Code', tools: 'Ignore this block if this session has no mcp__apra-fleet__kb_* tools.', rules: HOOK_RULES },
  agy: {
    opener: 'the agent CLI',
    tools: 'Call them on the MCP server apra-fleet, for example its tool kb_query; ignore this block if there is no such server.',
    rules: SERVER_INSTRUCTIONS_RULES,
    // No other source gives them there; Claude Code has them from the server.
    rulesWithRepoFolder: true,
  },
};

export function scopeLines(scope, client = CLIENTS.claude) {
  const where = (f) => f.replace(/\\/g, '/');
  switch (scope.kind) {
    case 'repo':
      return [scope.repository
        ? `KB scope for this session: ${scope.repository} (repository folder ${where(scope.folder)}). It is fixed for the session: cd does not change it.`
        : `KB scope for this session: the repository at ${where(scope.folder)}. Its origin is not a network remote, so a remote HTTP KB provider gets no repository identity for it; a local KB works. It is fixed for the session: cd does not change it.`];
    case 'not-a-repo':
      if (scope.repoFolder) return ["[fleet-kb] KB scope: none, not a git repository. To use a repository below it, pass repo_folder (its folder) on the calls that take it; otherwise kb_* calls fail (E-SELF-NOT-A-REPO). Never git init."];
      return [`[fleet-kb] KB scope: none, not a git repository: kb_* calls fail (E-SELF-NOT-A-REPO); skip them, never git init. For the KB, open ${client.opener} in a repository.`];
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
export function renderContext(scope, { mode = 'full', cap = MAX_CHARS, client = CLIENTS.claude } = {}) {
  const scopePart = scopeLines(scope, client);
  if (scopePart.length === 0) return '';
  // Rules are only useful when kb_* calls can succeed.
  const usable = scope.kind === 'repo' || (!!scope.repoFolder && !!client.rulesWithRepoFolder);
  const rulesApply = usable && mode !== 'scope-only';
  // Outside a repository, without rules, the one short line is all a session needs.
  if (scope.kind === 'not-a-repo' && !rulesApply) return fit(scopePart.join('\n'), cap);
  const head = [header(rulesApply ? `fleet-kb rules v${RULES_VERSION}` : 'fleet-kb scope', client), ...scopePart];
  if (!rulesApply) return fit(head.join('\n'), cap);
  return renderRules(head, client.rules, cap);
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

const ON = ['on', '1', 'true', 'yes'];
const forcedHeadless = (env) => ON.includes(String(env.FLEET_KB_HEADLESS || '').trim().toLowerCase());

/**
 * True in a non-interactive session: claude -p and the Agent SDK set
 * CLAUDE_CODE_ENTRYPOINT to sdk-cli, sdk-ts or sdk-py, also when the parent
 * process carried cli. apra-fleet dispatches members with claude -p.
 * FLEET_KB_HEADLESS=on keeps the note in such sessions.
 */
export function skipHeadless(env) {
  if (forcedHeadless(env)) return false;
  return /^sdk-/i.test(String(env.CLAUDE_CODE_ENTRYPOINT || '').trim());
}

/** apra-fleet sets this to 1 for every agy process it starts; agy itself does not mark a non-interactive session. */
export const DISPATCH_ENV = 'APRA_FLEET_DISPATCHED';

/** True in an agy session that apra-fleet dispatched. FLEET_KB_HEADLESS=on keeps the note there too. */
export function skipDispatched(env) {
  return !forcedHeadless(env) && ON.includes(String(env[DISPATCH_ENV] || '').trim().toLowerCase());
}

function fleetDataDir(env) {
  return env.APRA_FLEET_DATA_DIR || path.join(os.homedir(), '.apra-fleet', 'data');
}

/**
 * True when this install has a KB config: the check the apra-fleet server makes
 * before it sends the rules (kbConfigPresent in src/services/knowledge/kb-config.ts).
 */
export function kbConfigured(dataDir) {
  return fs.existsSync(path.join(dataDir, 'knowledge', 'config.json'));
}

/** True when the user turned the rules off for every client (the server checks the same file). */
export function kbRulesOff(dataDir) {
  return fs.existsSync(path.join(dataDir, 'knowledge', 'usage-rules-off'));
}

/** [major, minor, patch] of an apra-fleet version such as v0.4.6_abc123, or undefined. */
export function parseFleetVersion(value) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:_[0-9A-Za-z]+)?$/.exec(String(value ?? '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

function below(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

/** True when `pid` is a running process. EPERM means it runs under another user. */
export function pidAlive(pid) {
  // 0 and negative pids signal process groups, never one server.
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readServerInfo(dataDir) {
  return JSON.parse(fs.readFileSync(path.join(dataDir, 'server.json'), 'utf8'));
}

function runningServerSays(dataDir, key) {
  try {
    const info = readServerInfo(dataDir);
    return info?.[key] === true && pidAlive(info.pid);
  } catch {
    return false;
  }
}

/** True when the running apra-fleet server says it sends the rules. */
export const runningServerSendsRules = (dataDir) => runningServerSays(dataDir, 'sendsKbRules');

/**
 * The scope the note names. In a folder that is no repository, `repoFolder` is
 * set when the running server takes repo_folder and a repository may be below.
 */
function sessionScope(dir, git, dataDir) {
  const scope = resolveScope(dir, git);
  if (scope.kind !== 'not-a-repo' || !runningServerSays(dataDir, 'kb_repo_folder')) return scope;
  return { ...scope, repoFolder: mayHoldRepository(dir) };
}

/**
 * The version of the running apra-fleet server when it is below 0.4.6, else
 * undefined. Every apra-fleet server from 0.4.4 on records its pid and version
 * in <data dir>/server.json while it runs (src/index.ts). A crash leaves the
 * file behind, so it counts only while its pid runs. Absent, unreadable or
 * stale: undefined, and the header's "needs apra-fleet 0.4.6+" is the only check.
 */
export function fleetTooOld(dataDir) {
  try {
    const info = readServerInfo(dataDir);
    if (!pidAlive(info?.pid)) return undefined;
    const v = parseFleetVersion(info.version);
    return v && below(v, MIN_FLEET_VERSION) ? String(info.version) : undefined;
  } catch {
    return undefined;
  }
}

// apra-fleet installs the plugins it ships into a local folder marketplace named
// apra-fleet-local under <home>/.apra-fleet/claude-plugins (always the home
// folder: apra-fleet has no override for it).
export const BUILTIN_MARKETPLACE = 'apra-fleet-local';
export const BUILTIN_ID = `fleet-kb@${BUILTIN_MARKETPLACE}`;
export const INTERIM_ID = 'fleet-kb@apra';
export const INTERIM_NOTICE = "[fleet-kb] Tell the user once: apra-fleet's built-in fleet-kb is active; you can uninstall " +
  INTERIM_ID + ' (claude plugin uninstall ' + INTERIM_ID + ').';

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

/** Claude Code's user settings: $CLAUDE_CONFIG_DIR/settings.json, else <home>/.claude/settings.json. */
export function claudeSettingsFile(env = process.env, home = os.homedir()) {
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'settings.json');
}

/**
 * True only when Claude Code's user settings enable the built-in copy
 * (enabledPlugins, where apra-fleet installs it). Missing or unreadable: false.
 */
export function builtinEnabled(env = process.env, home = os.homedir()) {
  try {
    const settings = JSON.parse(fs.readFileSync(claudeSettingsFile(env, home), 'utf8'));
    const enabled = settings?.enabledPlugins;
    return !!enabled && typeof enabled === 'object' && Object.hasOwn(enabled, BUILTIN_ID) && enabled[BUILTIN_ID] === true;
  } catch {
    return false;
  }
}

/**
 * True when the apra-fleet install here sends the rules as MCP server
 * instructions: it has a KB config, and its build is one that sends them (only
 * such a build lays out the built-in copy, enabled or not, or says so in server.json).
 */
export function serverSendsRules(pluginRoot, home, dataDir) {
  return kbConfigured(dataDir) && (isBuiltinCopy(pluginRoot, home) || builtinInstalled(home) || runningServerSendsRules(dataDir));
}

/**
 * The interim-copy line, or undefined when this is the built-in copy, or the
 * built-in copy is not installed and enabled (then this copy says the scope).
 */
export function interimNotice(pluginRoot, home = os.homedir(), env = process.env) {
  return !isBuiltinCopy(pluginRoot, home) && builtinInstalled(home) && builtinEnabled(env, home)
    ? INTERIM_NOTICE : undefined;
}

const OWN_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/**
 * The hook's stdout for one invocation ('' for nothing). Pure apart from git and
 * a few local file checks; `deps` (git, gitPath, pluginRoot, home) replace them in tests.
 * `format` 'agy': run by apra-fleet as an Antigravity CLI SessionStart hook
 * (input `cwd`, output `injectSteps`). agy does not show MCP server instructions
 * to the model (it writes them to a file and gives a pointer), so there the hook
 * gives the rules too, unless they are turned off. A session apra-fleet dispatched gets nothing
 * (DISPATCH_ENV; CLAUDE_CODE_ENTRYPOINT is Claude Code's, so it is not read here). It skips the
 * version gate (such a build is past 0.4.6).
 */
export function buildOutput(input, env = process.env, deps = {}, format = 'claude') {
  const mode = hookMode(env);
  if (mode === 'off') return '';
  // No fleet data dir on this machine: no local fleet server, so no kb_* scope.
  const dataDir = fleetDataDir(env);
  if (!fs.existsSync(dataDir)) return '';
  const pluginRoot = deps.pluginRoot || env.CLAUDE_PLUGIN_ROOT || OWN_ROOT;
  const home = deps.home || os.homedir();
  // apra-fleet installs these two for everyone: nothing for someone who never
  // set up a KB, unless they asked for the scope line (FLEET_KB_HOOK=scope-only).
  const installedByFleet = format === 'agy' || isBuiltinCopy(pluginRoot, home);
  if (installedByFleet && mode !== 'scope-only' && !kbConfigured(dataDir)) return '';
  if (format === 'agy') {
    if (skipDispatched(env)) return '';
    const dir = (typeof input?.cwd === 'string' && input.cwd) ||
      (Array.isArray(input?.workspacePaths) && typeof input.workspacePaths[0] === 'string' && input.workspacePaths[0]) || process.cwd();
    const gitPath = deps.gitPath !== undefined ? deps.gitPath : findGit(env);
    const git = deps.git || ((folder, args, opts) => runGit(gitPath, folder, args, opts));
    const context = renderContext(sessionScope(dir, git, dataDir), { mode: mode === 'full' && kbRulesOff(dataDir) ? 'scope-only' : mode, client: CLIENTS.agy });
    return context ? JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: context } }] }) : '';
  }

  if (skipHeadless(env)) return '';
  const say = (context) => (context
    ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context } })
    : '');
  const noRulesHere = kbRulesOff(dataDir) || serverSendsRules(pluginRoot, home, dataDir);
  // apra-fleet's own copy is installed and enabled, and the rules are not this copy's to give: it only says it can go.
  const notice = noRulesHere ? interimNotice(pluginRoot, home, env) : undefined;
  if (notice) return say(notice);
  const old = fleetTooOld(dataDir);
  if (old) {
    return say(`[fleet-kb] apra-fleet ${old} is running; fleet-kb's KB rules need apra-fleet 0.4.6 or later, so none are added. Upgrade: ${INSTALL_URL}`);
  }

  // CLAUDE_PROJECT_DIR is the folder the session was opened in, which is what
  // Claude Code offers fleet as its MCP root; the hook's cwd can drift after a cd.
  const dir = env.CLAUDE_PROJECT_DIR || (typeof input?.cwd === 'string' ? input.cwd : '') || process.cwd();
  const gitPath = deps.gitPath !== undefined ? deps.gitPath : findGit(env);
  const git = deps.git || ((folder, args, opts) => runGit(gitPath, folder, args, opts));
  // The server already sends the rules, or the user turned them off: say only the scope.
  const effective = mode === 'full' && noRulesHere ? 'scope-only' : mode;
  return say(renderContext(sessionScope(dir, git, dataDir), { mode: effective }));
}

/**
 * The hook input JSON, or {} when stdin is a terminal, is not JSON, or does not
 * reach end of input within `timeoutMs` (a launcher that never closes stdin
 * must not hold the session until the hook timeout).
 */
export function readStdin(stream = process.stdin, timeoutMs = STDIN_TIMEOUT_MS) {
  return new Promise((resolve) => {
    if (stream.isTTY) { resolve({}); return; }
    let raw = '';
    let done = false;
    const finish = (text) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stream.destroy();
      try {
        const parsed = JSON.parse(text);
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        resolve({});
      }
    };
    const timer = setTimeout(() => finish(''), timeoutMs);
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => { raw += chunk; });
    stream.on('end', () => finish(raw));
    stream.on('error', () => finish(''));
  });
}

async function main() {
  try {
    const format = process.argv.includes('--format=agy') ? 'agy' : 'claude';
    const out = buildOutput(await readStdin(), process.env, {}, format);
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
