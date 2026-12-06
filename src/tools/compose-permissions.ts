import { escapePowerShellArgInner } from '../utils/shell-escape.js';
import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'url';
import { dirname } from 'path';
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
import { getStrategy } from '../services/strategy.js';
import { memberIdentifier, resolveMember } from '../utils/resolve-member.js';
import { getProvider } from '../providers/index.js';
import { seedWorkspaceTrust, workspaceTrustTransportFor, memberSecretFileChannelFor } from '../utils/workspace-trust.js';
import { perFolderMcpEntryNeeded, REMOTE_SESSION_MCP_FILE } from '../services/session-mcp-config.js';
import { memberMcpHeaders } from '../services/member-access-secret.js';
import {
  deleteMemberFile,
  ensureGitExcluded,
  memberMcpUrl,
  pruneLegacyMcpEntries,
  readMemberFile,
  quotePosixPath,
  quotePwshPath,
  MemberConfigError,
  MEMBER_MCP_SERVER_NAME,
  memberMcpAllowRules,
  readMemberJson,
  removeGitExcluded,
  writeMemberJson,
} from '../services/member-config-io.js';
import { agyCommandRules } from '../providers/agy.js';
import { agyProcessKillDenyRules, claudeProcessKillDenyRules, isProcessKillGrant } from '../services/process-kill-rules.js';
import type { ProviderAdapter } from '../providers/provider.js';
import type { Agent } from '../types.js';
import type { MemberShell } from '../os/os-commands.js';
import { getAgentShell, isPosixShell } from '../utils/agent-helpers.js';
import { ensureAgyProject } from '../services/agy-project.js';
import { getMemberHomeDir } from '../services/member-home.js';
import { recordFleetMcpStatus, getAgent, updateAgent } from '../services/registry.js';
import { getProviderInstallConfig, INSTALLABLE_LLM_PROVIDERS, readInstallConfig } from '../cli/config.js';

export const composePermissionsSchema = z.object({
  ...memberIdentifier,
  role: z.enum(['doer', 'reviewer']).optional().describe('Role determines base profile (doer = broad build/test, reviewer = read + feedback + test). The hard-rejected NEVER_AUTO_GRANT patterns are wildcard-matched (not exact-matched) against a normalized form of each request and cover sudo/su/doas, `bash -c`/`sh -c`/eval, env/printenv, nc/nmap, `chmod 777`, process-killing commands (kill, pkill, killall, taskkill, tskill, Stop-Process, wmic process delete/terminate; Bash or PowerShell form, any case, path or .exe), any catch-all such as Bash(*), and any payload containing a shell-chaining metacharacter (| ; && backtick $(). Every composed config also carries deny rules for process-killing commands; they reduce the risk of a role killing processes it did not start but cannot rule it out while other interpreters (e.g. Bash(bash:*)) are allowed. Provide at least one of role or tags.'),
  tags: z.array(z.string()).optional().describe('Member tags. Include "doer" or "reviewer" to set the primary mode (default doer); other tags (e.g. "gpu", "devops") load tag-<name>.json profiles and merge additively. When both role and tags are given, tags wins.'),
  project_folder: z.string().optional().describe('Local project folder containing permissions.json ledger. Omit to skip ledger merge.'),
  grant: z.array(z.string()).optional().describe('Reactive mode: additional permissions to grant (e.g. ["Bash(docker:*)", "Bash(docker-compose:*)"]). Appended to current permissions and re-delivered.'),
  grant_reason: z.string().optional().describe('Reason for the grant (stored in ledger)'),
  dry_run: z.boolean().optional().describe('Compose only: return the allow list the role/tags (plus detected stacks, plus the ledger when project_folder is given) would deliver, as JSON text {"dry_run":true,"mode","stacks","allow"}, without writing anything to the member. Ignored with grant. Use it to check whether a grant is within the member\'s composed policy.'),
});

export type ComposePermissionsInput = z.infer<typeof composePermissionsSchema>;

// my-beads-db-27m.27: these are quick local filesystem probes (mkdir/cat/echo/
// PowerShell one-liners) that normally complete in milliseconds under
// LocalStrategy, but under full-suite parallel test load the host can be too
// contended to even schedule the spawned shell for several seconds -- and
// since none of these commands stream progress output, that whole stall
// counts as "inactivity" against strategy.ts's rolling inactivity timer
// (LocalStrategy.execCommand's resetInactivityTimer/settle). The old 5000ms
// value fired spuriously under that contention (register-member.test.ts AC3);
// 15000ms leaves real headroom for host contention while still being a hard,
// killable ceiling -- not a bump to vitest's own per-test timeout, and not a
// removal of the inactivity ceiling itself.
const LOCAL_FS_OP_TIMEOUT_MS = 15000;

// Stack marker files -> profile keys
const STACK_MAP: Record<string, string> = {
  'package.json': 'node',
  'Cargo.toml': 'rust',
  'requirements.txt': 'python',
  'pyproject.toml': 'python',
  'setup.py': 'python',
  'go.mod': 'go',
  'build.gradle': 'jvm',
  'pom.xml': 'jvm',
  'Makefile': 'cpp',
  'CMakeLists.txt': 'cpp',
  'composer.json': 'php',
};

// Co-occurrence: granting one tool often means needing related tools
const CO_OCCURRENCE: Record<string, string[]> = {
  'Bash(docker:*)': ['Bash(docker-compose:*)', 'Bash(docker buildx:*)'],
  'Bash(kubectl:*)': ['Bash(helm:*)'],
  'Bash(terraform:*)': ['Bash(terragrunt:*)'],
  'Bash(pip:*)': ['Bash(pip3:*)'],
  'Bash(python:*)': ['Bash(python3:*)'],
};

// Never auto-grant - require user escalation.
//
// apra-fleet PR#416 review (finding 3): this was previously a seven-entry Set
// checked with exact string equality, so `Bash(sudo *)`, `Bash(sudo:*) `
// (trailing space), `Bash(bash -c *)`, `Bash(sh -c *)`, `Bash(*)` and
// `Bash(curl *|sh)` all sailed straight through -- i.e. arbitrary code
// execution was one whitespace character away from being auto-grantable.
// These are now wildcard *patterns* matched against a normalized form of the
// requested permission. A denylist can never be complete (`Bash(perl -e *)`,
// `Bash(node -e *)`, `Bash(make *)` remain arbitrary-execution in practice);
// it is the unconditional floor that applies to EVERY caller of this tool.
const NEVER_AUTO_GRANT_PATTERNS = [
  'Bash(sudo*)',
  'Bash(su *)',
  'Bash(doas*)',
  'Bash(*bash -c*)',
  'Bash(*sh -c*)',
  'Bash(*eval*)',
  'Bash(chmod 777*)',
  'Bash(env*)',
  'Bash(printenv*)',
  'Bash(nc*)',
  'Bash(nmap*)',
];

// Shell metacharacters that turn a single approved command into an arbitrary
// command chain. A grant payload containing any of these is rejected
// structurally, regardless of which command it names.
const SHELL_CHAINING_METACHARS = ['|', ';', '&&', '`', '$('];

/** Escapes a string for literal use inside a RegExp, except '*' which callers
 *  handle separately as the wildcard token. */
function escapeRegExpExceptStar(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

/** Matches `permission` against `pattern`, treating '*' in the pattern as a
 *  wildcard (matches any run of characters, including none) rather than a
 *  literal character. Falls back to exact equality for a wildcard-free
 *  pattern. */
function matchesDenyPattern(pattern: string, permission: string): boolean {
  const regex = new RegExp(`^${pattern.split('*').map(escapeRegExpExceptStar).join('.*')}$`);
  return regex.test(permission);
}

/** True for a config path anchored at the MEMBER's home directory rather than
 *  at its work folder (see resolveRemotePath). */
function isHomeAnchored(configPath: string): boolean {
  return configPath.startsWith('~/') || configPath.startsWith('~\\');
}

/** Splits `Tool(payload)` into its parts; returns null for a bare tool name. */
function splitPermission(permission: string): { tool: string; payload: string } | null {
  const m = /^([A-Za-z_][A-Za-z0-9_-]*)\((.*)\)$/.exec(permission.trim());
  if (!m) return null;
  return { tool: m[1]!, payload: m[2]! };
}

/**
 * Canonical form used for denylist matching only (never for storage or
 * delivery). Trims, collapses internal whitespace, and treats the ':' that
 * separates the command token from its argument pattern as equivalent to a
 * space, so `Bash(sudo:*)` and `Bash(sudo *)` are the same request.
 */
export function normalizePermission(permission: string): string {
  const s = permission.trim().replace(/\s+/g, ' ');
  const parts = splitPermission(s);
  if (!parts) return s;
  const payload = parts.payload.replace(':', ' ').replace(/\s+/g, ' ').trim();
  return `${parts.tool}(${payload})`;
}

/**
 * True when the requested permission must never be granted without explicit
 * user escalation. Four independent rules, any of which rejects:
 *  1. catch-all: a payload that is nothing but wildcards/whitespace -- e.g.
 *     `Bash(*)` -- which is not "a wider grant", it is unrestricted execution.
 *  2. shell chaining: the payload contains |, ;, &&, a backtick, or $( .
 *  3. pattern match against NEVER_AUTO_GRANT_PATTERNS.
 *  4. a process-killing command (isProcessKillGrant): kill, pkill, killall,
 *     taskkill, tskill, Stop-Process, wmic process delete/terminate. A local
 *     member shares its host with the fleet server and other sprints, so a
 *     kill by name there takes them down.
 */
export function isNeverAutoGrant(permission: string): boolean {
  const normalized = normalizePermission(permission);
  const parts = splitPermission(normalized);
  const payload = parts?.payload ?? '';

  // 1. Catch-all grant (Bash(*), Bash( ** ), ...).
  if (parts && payload.replace(/[*\s]/g, '') === '') return true;

  // 2. Shell chaining metacharacters anywhere in the payload.
  if (SHELL_CHAINING_METACHARS.some(meta => payload.includes(meta))) return true;

  // 3. Explicit deny patterns (wildcard-aware).
  if (NEVER_AUTO_GRANT_PATTERNS.some(pattern => matchesDenyPattern(pattern, normalized))) return true;

  // 4. Process-killing commands (token-anchored, case-insensitive).
  return isProcessKillGrant(permission);
}

/** Drops process-killing grants from a composed allow list: a profile, stack
 *  or ledger entry written before they were refused must never re-grant one
 *  (the composed deny rules cover them as well). */
function withoutProcessKillGrants(allow: Iterable<string>, dropped?: string[]): string[] {
  return [...allow].filter(p => {
    if (!isProcessKillGrant(p)) return true;
    dropped?.push(p);
    return false;
  });
}

/** The delivery warning naming grants withoutProcessKillGrants removed, so an
 *  entry a member or operator had configured never disappears silently. */
function droppedKillGrantsWarning(dropped: string[]): string[] {
  const unique = [...new Set(dropped)];
  return unique.length
    ? [`Removed process-killing grants (refused by policy): ${unique.join(', ')}`]
    : [];
}

interface Ledger {
  stacks: string[];
  granted: Array<{ permission: string; reason: string; date: string }>;
}

function isCompleteProfilesDir(profilesDir: string): boolean {
  try {
    return ['base-dev.json', 'base-reviewer.json']
      .every(file => fs.statSync(path.join(profilesDir, file)).isFile());
  } catch {
    return false;
  }
}

export function findProfilesDir(homeDir = os.homedir(), startDir = __dirname): string {
  const searched: string[] = [];
  const installConfig = readInstallConfig(path.join(homeDir, '.apra-fleet', 'data', 'install-config.json'));
  const providerIndex = new Map<string, number>(
    INSTALLABLE_LLM_PROVIDERS.map((provider, index) => [provider, index] as const),
  );
  const installedProviders = Object.entries(installConfig.providers)
    .filter(([provider, config]) => providerIndex.has(provider) && config !== null && typeof config === 'object')
    .map(([provider, config]) => ({
      provider: provider as typeof INSTALLABLE_LLM_PROVIDERS[number],
      installedAt: typeof config.installedAt === 'string' ? Date.parse(config.installedAt) : NaN,
    }))
    .sort((a, b) => {
      const aValid = !Number.isNaN(a.installedAt);
      const bValid = !Number.isNaN(b.installedAt);
      if (aValid !== bValid) return aValid ? -1 : 1;
      if (aValid && a.installedAt !== b.installedAt) return b.installedAt - a.installedAt;
      return providerIndex.get(a.provider)! - providerIndex.get(b.provider)!;
    })
    .map(({ provider }) => provider);
  const installedSet = new Set(installedProviders);
  const providers = [
    ...installedProviders,
    ...INSTALLABLE_LLM_PROVIDERS.filter(provider => !installedSet.has(provider)),
  ];

  for (const provider of providers) {
    const candidate = path.join(getProviderInstallConfig(provider, homeDir).fleetSkillsDir, 'profiles');
    searched.push(candidate);
    if (isCompleteProfilesDir(candidate)) return candidate;
  }
  // Installed (legacy): ~/.claude/skills/pm/profiles/
  const installedPm = path.join(homeDir, '.claude', 'skills', 'pm', 'profiles');
  searched.push(installedPm);
  if (isCompleteProfilesDir(installedPm)) return installedPm;
  // Dev: walk up from __dirname looking for skills/fleet/profiles/
  let dir = startDir;
  for (let i = 0; i < 6; i++) {
    const candidateFleet = path.join(dir, 'skills', 'fleet', 'profiles');
    searched.push(candidateFleet);
    if (isCompleteProfilesDir(candidateFleet)) return candidateFleet;
    const candidatePm = path.join(dir, 'skills', 'pm', 'profiles');
    searched.push(candidatePm);
    if (isCompleteProfilesDir(candidatePm)) return candidatePm;
    dir = path.dirname(dir);
  }
  throw new Error(`No complete profiles directory (base-dev.json + base-reviewer.json) found. Searched: ${searched.join(', ')}`);
}

function loadProfile(profilesDir: string, name: string): any {
  const filePath = path.join(profilesDir, `${name}.json`);
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
}

function loadLedger(projectFolder: string): Ledger {
  const ledgerPath = path.join(projectFolder, 'permissions.json');
  if (fs.existsSync(ledgerPath)) {
    const raw = JSON.parse(fs.readFileSync(ledgerPath, 'utf-8'));
    return { stacks: raw.stacks ?? [], granted: raw.granted ?? [] };
  }
  return { stacks: [], granted: [] };
}

function saveLedger(projectFolder: string, ledger: Ledger): void {
  // A caller may name a ledger folder that does not exist yet (fleet-sprint
  // keeps one per member so grants survive into the next sprint).
  fs.mkdirSync(projectFolder, { recursive: true });
  const ledgerPath = path.join(projectFolder, 'permissions.json');
  fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + '\n');
}

async function detectStacks(agent: Agent, projectSubdir?: string): Promise<string[]> {
  const found = new Set<string>();

  if (agent.agentType === 'local') {
    let localDir = agent.workFolder;
    if (projectSubdir) {
      const subDir = path.join(agent.workFolder, projectSubdir);
      if (fs.existsSync(subDir)) {
        localDir = subDir;
      }
    }
    try {
      if (fs.existsSync(localDir)) {
        for (const [marker, stack] of Object.entries(STACK_MAP)) {
          if (fs.existsSync(path.join(localDir, marker))) {
            found.add(stack);
          }
        }
        const entries = fs.readdirSync(localDir);
        for (const entry of entries) {
          if (entry.endsWith('.sln') || entry.endsWith('.csproj')) {
            found.add('dotnet');
            break;
          }
        }
      }
    } catch {
      // directory missing or unreadable
    }
    return [...found];
  }

  const strategy = getStrategy(agent);
  const markers = Object.keys(STACK_MAP).join(' ');
  // Resolve the directory to check on the member: prefer <workFolder>/<projectSubdir>,
  // fall back to workFolder root. Using an absolute cd ensures remote (SSH) members
  // check the right directory instead of defaulting to their home directory.
  const rootDir = agent.workFolder.replace(/\\/g, '/');
  const checkDir = projectSubdir
    ? `${agent.workFolder}/${projectSubdir}`.replace(/\\/g, '/')
    : rootDir;
  // The fallback to the work folder root is real: `cd <sub> || cd <root>`.
  // A project_folder whose basename is not a subfolder of the work folder
  // (e.g. a ledger folder kept elsewhere) used to detect NO stacks at all and
  // silently drop the stack grants (npm/node/...) from the composed config.
  const cdCmd = checkDir === rootDir
    ? `cd "${rootDir}" 2>/dev/null`
    : `{ cd "${checkDir}" 2>/dev/null || cd "${rootDir}" 2>/dev/null; }`;

  const isWindows = agent.os === 'windows';
  const shell = getAgentShell(agent);
  const posix = isPosixShell(isWindows, shell);

  if (posix) {
    const result = await strategy.execCommand(`${cdCmd} && ls ${markers} 2>/dev/null || true`, 10000);
    for (const line of result.stdout.split('\n')) {
      const file = line.trim();
      if (STACK_MAP[file]) found.add(STACK_MAP[file]);
    }
    const dotnetCheck = await strategy.execCommand(`${cdCmd} && ls *.sln *.csproj 2>/dev/null || true`, LOCAL_FS_OP_TIMEOUT_MS);
    if (dotnetCheck.stdout.trim()) found.add('dotnet');
  } else {
    // Windows PowerShell remote member: Get-ChildItem to enumerate files
    const winDir = checkDir.replace(/\//g, '\\');
    const winRootDir = rootDir.replace(/\//g, '\\');
    const pathsToCheck = checkDir === rootDir
      ? `'${escapePowerShellArgInner(winRootDir)}'`
      : `'${escapePowerShellArgInner(winDir)}', '${escapePowerShellArgInner(winRootDir)}'`;
    const psCmd = `Get-ChildItem -LiteralPath @(${pathsToCheck}) -File -ErrorAction SilentlyContinue | ForEach-Object { $_.Name }`;
    const result = await strategy.execCommand(psCmd, 10000);
    for (const line of result.stdout.split(/\r?\n/)) {
      const file = line.trim();
      if (STACK_MAP[file]) found.add(STACK_MAP[file]);
      if (file.endsWith('.sln') || file.endsWith('.csproj')) found.add('dotnet');
    }
  }
  return [...found];
}

function compose(profilesDir: string, role: string, stacks: string[], ledger: Ledger, dropped?: string[]): string[] {
  const baseName = role === 'doer' ? 'base-dev' : 'base-reviewer';
  const base = loadProfile(profilesDir, baseName);
  const perms = new Set<string>(base?.permissions?.allow ?? []);
  // Every member-allowlisted fleet tool (kb_*, code_*, ...): see memberMcpAllowRules.
  for (const rule of memberMcpAllowRules()) perms.add(rule);

  const roleKey = role === 'doer' ? 'dev' : 'reviewer';
  for (const stack of stacks) {
    const profile = loadProfile(profilesDir, stack);
    if (profile?.[roleKey]) {
      for (const p of profile[roleKey]) perms.add(p);
    }
  }

  // Merge ledger grants
  for (const entry of ledger.granted) {
    perms.add(entry.permission);
  }

  return withoutProcessKillGrants(perms, dropped);
}

/** Determine the primary permission mode from tags and/or role.
 *  Precedence: first of 'doer'/'reviewer' appearing in tags wins (tags beats role);
 *  otherwise fall back to role; default to 'doer'. */
function resolvePrimaryMode(role: string | undefined, tags: string[] | undefined): 'doer' | 'reviewer' {
  if (tags?.length) {
    for (const tag of tags) {
      if (tag === 'doer' || tag === 'reviewer') return tag;
    }
  }
  if (role === 'doer' || role === 'reviewer') return role;
  return 'doer';
}

/** Tag-aware composition. Loads the base profile for the primary mode, merges stack
 *  profiles keyed by mode, then merges tag-<name>.json for every non-mode tag, plus
 *  ledger grants. Additive (Set-based) merge -- order-independent, deduplicated. */
function composeFromTags(profilesDir: string, mode: 'doer' | 'reviewer', tags: string[], stacks: string[], ledger: Ledger, dropped?: string[]): string[] {
  const baseName = mode === 'doer' ? 'base-dev' : 'base-reviewer';
  const base = loadProfile(profilesDir, baseName);
  const perms = new Set<string>(base?.permissions?.allow ?? []);
  // Every member-allowlisted fleet tool (kb_*, code_*, ...): see memberMcpAllowRules.
  for (const rule of memberMcpAllowRules()) perms.add(rule);

  const profileKey = mode === 'doer' ? 'dev' : 'reviewer';

  // Stack profiles (detected from the project), keyed by mode
  for (const stack of stacks) {
    const profile = loadProfile(profilesDir, stack);
    if (profile?.[profileKey]) {
      for (const p of profile[profileKey]) perms.add(p);
    }
  }

  // Custom tag profiles: tag-<name>.json for each non-mode tag. Unknown tags
  // (no matching profile file) are silently ignored.
  for (const tag of tags) {
    if (tag === 'doer' || tag === 'reviewer') continue;
    const profile = loadProfile(profilesDir, `tag-${tag}`);
    if (profile?.[profileKey]) {
      for (const p of profile[profileKey]) perms.add(p);
    }
  }

  // Merge ledger grants
  for (const entry of ledger.granted) {
    perms.add(entry.permission);
  }

  return withoutProcessKillGrants(perms, dropped);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Recursively merges `source` into `target`: nested plain objects merge key
 *  by key (union of both sides); everything else (arrays, scalars) from
 *  `source` overwrites the same key in `target`. This is what lets
 *  compose_permissions rewrite `permissions`/`mcpServers.apra-fleet` while
 *  preserving unrelated entries register_member already wrote to the same
 *  file (e.g. `mcpServers['apra-fleet-member']`, which carries the member's
 *  live JWT and was previously destroyed by a wholesale overwrite). */
export function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...target };
  for (const [key, value] of Object.entries(source)) {
    if (isPlainObject(value) && isPlainObject(result[key])) {
      result[key] = deepMerge(result[key] as Record<string, unknown>, value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

/** deepMerge, except that an array present on both sides becomes the union of
 *  the two (existing entries first, then new ones not already present). Used
 *  for agy's reactive grant, which must add rules to the project file's allow
 *  list without discarding the ones compose_permissions wrote before. */
export function deepMergeUnion(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...target };
  for (const [key, value] of Object.entries(source)) {
    const current = result[key];
    if (isPlainObject(value) && isPlainObject(current)) {
      result[key] = deepMergeUnion(current, value);
    } else if (Array.isArray(value) && Array.isArray(current)) {
      const merged = [...current];
      for (const v of value) {
        if (!merged.some(m => stableStringify(m) === stableStringify(v))) merged.push(v);
      }
      result[key] = merged;
    } else {
      result[key] = value;
    }
  }
  return result;
}

/** The process-kill deny rules compose writes, in every provider form. */
const FLEET_PROCESS_KILL_DENY_RULES = new Set<string>([
  ...claudeProcessKillDenyRules(),
  ...agyProcessKillDenyRules(agyCommandRules),
]);

/** A deny rule fleet derives: one for the member's own apra-fleet server
 *  (claude's mcp__apra-fleet__<tool>, agy's mcp(apra-fleet/<tool>)), or one of
 *  the exact process-kill deny rules compose writes. Only these may be dropped
 *  from an existing deny list, and only when compose no longer derives them --
 *  they are fleet's to retire. Any other rule, including a user's own variant
 *  such as `Bash(kill -9:*)`, is never dropped. */
function isFleetDerivedDenyRule(rule: unknown): boolean {
  return typeof rule === 'string'
    && (rule.startsWith(`mcp__${MEMBER_MCP_SERVER_NAME}__`)
      || rule.startsWith(`mcp(${MEMBER_MCP_SERVER_NAME}/`)
      || FLEET_PROCESS_KILL_DENY_RULES.has(rule));
}

/** Union of an existing deny list and the one compose derives: every existing
 *  rule is kept in its order (a user-authored rule is never dropped), new
 *  rules are appended, and the only rules removed are fleet-derived ones
 *  compose no longer derives (isFleetDerivedDenyRule). */
export function mergeDenyRules(existing: unknown[], composed: unknown[]): unknown[] {
  const composedKeys = new Set(composed.map(r => stableStringify(r)));
  const kept = existing.filter(r => !isFleetDerivedDenyRule(r) || composedKeys.has(stableStringify(r)));
  const merged = [...kept];
  for (const r of composed) {
    if (!merged.some(m => stableStringify(m) === stableStringify(r))) merged.push(r);
  }
  return merged;
}

/** deepMerge (arrays replace) for every key except a `deny` array present on
 *  both sides, which is merged with mergeDenyRules -- so a proactive compose,
 *  which resets `allow` to the composed profile, never discards a deny rule
 *  the user added to the same file (claude permissions.deny, agy
 *  permissionGrants.deny, copilot tools.deny). */
export function deepMergeKeepDeny(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...target };
  for (const [key, value] of Object.entries(source)) {
    const current = result[key];
    if (isPlainObject(value) && isPlainObject(current)) {
      result[key] = deepMergeKeepDeny(current, value);
    } else if (key === 'deny' && Array.isArray(value) && Array.isArray(current)) {
      result[key] = mergeDenyRules(current, value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

/** Raised by deliverConfigFile when a config write does not verifiably land on
 *  the member (nonzero mkdir/write exit, or a read-back that does not match the
 *  intended content). Carries the target path so the caller can surface exactly
 *  which delivery failed. See apra-fleet-k4sc: the previous code discarded the
 *  exit code and never read the file back, so a failed write was reported as a
 *  successful grant (a silent no-op). */
export class ConfigDeliveryError extends Error {
  constructor(public readonly filePath: string, message: string) {
    super(message);
    this.name = 'ConfigDeliveryError';
  }
}

/** Short, single-line excerpt of a command's stderr for error messages. */
function stderrExcerpt(stderr: string | undefined): string {
  const s = (stderr ?? '').replace(/\s+/g, ' ').trim();
  return s ? `: ${s.slice(0, 300)}` : '';
}

/** Order-independent structural serialization used to compare a read-back JSON
 *  document against the intended merged content (keys sorted recursively). */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Deliver a single config file to the member.
 *  Creates parent directory and writes the content (JSON object or TOML string).
 *  JSON object content is deep-merged into whatever the file already
 *  contains remotely, rather than overwriting it wholesale -- other tools
 *  (e.g. register_member's mcpServers entry) may share the same file.
 *
 *  Every remote step is verified so a failed write can never be reported as a
 *  successful grant (apra-fleet-k4sc):
 *   1. mkdir and write exit codes are inspected; a nonzero code throws a
 *      ConfigDeliveryError carrying the command's exit code and stderr excerpt.
 *   2. After writing, the file is read back (cat on POSIX, Get-Content -Raw on
 *      Windows) and the intended content is confirmed to have landed -- for JSON
 *      the parsed document must structurally match the merged content; for a
 *      TOML/string payload the expected text must be present. A mismatch (empty
 *      file, wrong path, quoting fault, etc.) throws a ConfigDeliveryError. */
/** Join a work-folder-relative config path onto the member's absolute work
 *  folder, OS-appropriately. `strategy.execCommand` issues a raw shell/SSH
 *  exec with no cwd guarantee (LocalStrategy spawns with cwd=workFolder, but
 *  RemoteStrategy's ssh2 client.exec() defaults to the SSH user's home
 *  directory, not workFolder) -- so every command deliverConfigFile issues
 *  must use an absolute path, never a bare relative one. See apra-fleet
 *  incident: compose_permissions reported a verified grant while writing to
 *  ~/.claude/settings.local.json on a remote member instead of
 *  <workFolder>/.claude/settings.local.json -- the read-back verification
 *  passed because it re-read the same (wrong) relative path it had just
 *  written, so the mismatch was invisible to that check alone. */
function resolveRemotePath(
  workFolder: string,
  relPath: string,
  isWindows: boolean,
  shell?: MemberShell,
  homeDir?: string | null,
): string {
  // A "~/"-prefixed config path is HOME-anchored on the MEMBER, not relative to
  // its work folder. AGY needs this: the member's project file lives at
  // ~/.gemini/config/projects/<agyProjectId>.json, not under the work folder
  // (see AgyProvider.permissionConfigPaths).
  // `homeDir` is resolved in JavaScript by the caller via getMemberHomeDir --
  // never emitted as a literal "~/" or "$HOME" for the member's shell to
  // expand, because that member's shell may be PowerShell.
  if (relPath.startsWith('~/') || relPath.startsWith('~\\')) {
    if (!homeDir) {
      throw new ConfigDeliveryError(
        relPath,
        'config path is home-anchored but the member\'s home directory could not be resolved',
      );
    }
    return resolveRemotePath(homeDir, relPath.slice(2), isWindows, shell);
  }
  if (isWindows) {
    const base = workFolder.replace(/[\\/]+$/, '').replace(/\//g, '\\');
    const winPath = `${base}\\${relPath.replace(/\//g, '\\')}`;
    // A Git-for-Windows member runs bash.exe, where a backslash inside double
    // quotes is a literal character, not a path separator. MSYS accepts the
    // drive-letter form with forward slashes ("C:/Users/..."), so hand bash
    // that instead. Every other Windows member (pwsh7/powershell5/unrecorded)
    // keeps the byte-identical backslash string it got before.
    if (isPosixShell(isWindows, shell)) return winPath.replace(/\\/g, '/');
    return winPath;
  }
  const base = workFolder.replace(/\/+$/, '');
  return `${base}/${relPath}`;
}

async function deliverConfigFile(
  strategy: Awaited<ReturnType<typeof getStrategy>>,
  agentOs: string,
  workFolder: string,
  filePath: string,
  content: Record<string, unknown> | string,
  shell?: MemberShell,
  homeDir?: string | null,
  opts: { unionArrays?: boolean } = {},
): Promise<void> {
  const isWindows = agentOs === 'windows';
  const posix = isPosixShell(isWindows, shell);
  const absPath = resolveRemotePath(workFolder, filePath, isWindows, shell, homeDir);
  const winPath = absPath.replace(/\//g, '\\');
  const dir = posix
    ? absPath.split('/').slice(0, -1).join('/')
    : winPath.split('\\').slice(0, -1).join('\\');
  // Paths are quoted per shell so a $, backtick or quote in a real path name is
  // passed through verbatim, never interpolated by the member's shell.
  const qPath = posix ? quotePosixPath(absPath) : quotePwshPath(winPath);
  const mkdirCmd = posix
    ? `mkdir -p ${quotePosixPath(dir)}`
    : `New-Item -ItemType Directory -Force ${quotePwshPath(dir)}`;
  const mkdirResult = await strategy.execCommand(mkdirCmd, LOCAL_FS_OP_TIMEOUT_MS);
  if (mkdirResult.code !== 0) {
    throw new ConfigDeliveryError(
      absPath,
      `could not create parent directory "${dir}" (exit ${mkdirResult.code})${stderrExcerpt(mkdirResult.stderr)}`,
    );
  }

  const readCmd = posix
    ? `cat ${qPath} 2>/dev/null || true`
    : `Get-Content -Raw ${qPath} -ErrorAction SilentlyContinue`;

  let mergedContent: Record<string, unknown> | string = content;
  if (isPlainObject(content)) {
    const readResult = await strategy.execCommand(readCmd, LOCAL_FS_OP_TIMEOUT_MS);
    let existing: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(readResult.stdout.trim());
      if (isPlainObject(parsed)) existing = parsed;
    } catch {
      // file missing, empty, or not JSON -- start from an empty object
    }
    // Drop the superseded fleet MCP entries (the old blanket
    // mcpServers['apra-fleet'] {disabled:true} switch and the retired
    // apra-fleet-member url+bearer entry) before merging -- deepMerge alone
    // would preserve them forever.
    pruneLegacyMcpEntries(existing);
    mergedContent = opts.unionArrays ? deepMergeUnion(existing, content) : deepMergeKeepDeny(existing, content);
  }

  const contentStr = typeof mergedContent === 'string'
    ? mergedContent
    : JSON.stringify(mergedContent, null, 2);

  const writeCmd = posix
    ? `cat > ${qPath} << 'FLEET_PERMS_EOF'\n${contentStr}\nFLEET_PERMS_EOF`
    : `[System.IO.File]::WriteAllText(${qPath}, '${escapePowerShellArgInner(contentStr)}', (New-Object System.Text.UTF8Encoding($false)))`;
  const writeResult = await strategy.execCommand(writeCmd, LOCAL_FS_OP_TIMEOUT_MS);
  if (writeResult.code !== 0) {
    throw new ConfigDeliveryError(
      absPath,
      `write command failed (exit ${writeResult.code})${stderrExcerpt(writeResult.stderr)}`,
    );
  }

  // Read the file back and confirm the intended content actually landed. This
  // catches the silent no-op class of failure that a nonzero exit code alone
  // would miss (e.g. a write that "succeeds" but resolves to the wrong path, or
  // a PowerShell quoting fault that writes nothing).
  const verifyResult = await strategy.execCommand(readCmd, LOCAL_FS_OP_TIMEOUT_MS);
  const readBack = verifyResult.stdout.trim();
  if (!readBack) {
    throw new ConfigDeliveryError(
      absPath,
      `read-back verification failed: file is empty or missing after a write that reported success`,
    );
  }
  if (typeof mergedContent === 'string') {
    if (!readBack.includes(contentStr.trim())) {
      throw new ConfigDeliveryError(
        absPath,
        `read-back verification failed: expected content is not present on disk`,
      );
    }
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readBack);
    } catch {
      throw new ConfigDeliveryError(
        absPath,
        `read-back verification failed: file on disk is not valid JSON`,
      );
    }
    if (stableStringify(parsed) !== stableStringify(mergedContent)) {
      throw new ConfigDeliveryError(
        absPath,
        `read-back verification failed: merged permissions did not land on disk`,
      );
    }
  }
}

/** fleetMcp unavailable reasons that only describe the per-folder member MCP
 *  entry compose writes -- a later successful compose has fixed exactly that,
 *  so it clears them. Install/session reasons are left for a real re-probe. */
const COMPOSE_OWNED_FLEET_MCP_REASONS = new Set([
  'member-config-unreadable',
  'member-config-unparseable',
  'member-config-changed',
  'opencode-config-tracked',
  'opencode-config-unparseable',
  'mcp-entry-missing',
]);

/** Plain-words cause for a MemberConfigError reason (compose output). */
function memberConfigWhy(reason: string): string {
  if (reason.endsWith('-tracked')) return 'tracked by git';
  if (reason.endsWith('-unparseable')) return 'not strict JSON';
  if (reason.endsWith('-unreadable')) return 'unreadable';
  if (reason.endsWith('-changed')) return 'being changed by another writer';
  return reason;
}

/** Outcome of syncMemberMcpConfig. `failure` is a hard failure message; `note`
 *  is a line for the compose output (why a member config was not edited, or a
 *  stale fleetMcp status that was cleared). */
interface MemberMcpSyncOutcome {
  failure?: string;
  note?: string;
  /** Set when a member config could not be safely edited (MemberConfigError reason). */
  notEditedReason?: string;
}

/**
 * Writes the member's per-folder apra-fleet MCP entry (?member=<uuid>) through
 * the provider's own mechanism, prunes legacy entries, and keeps every
 * work-folder file compose wrote out of the clone's `git status` via
 * .git/info/exclude (never a tracked file such as .gitignore or .mcp.json).
 *  - a member config it cannot safely edit (tracked, unparseable, unreadable)
 *    is RECOVERABLE: nothing is written to it, the member's fleetMcp status is
 *    recorded unavailable with the reason, and `note` says why;
 *  - on success, a previously recorded fleetMcp unavailable status that only
 *    described this entry (COMPOSE_OWNED_FLEET_MCP_REASONS) is cleared.
 */
async function syncMemberMcpConfig(
  agent: Agent,
  provider: ProviderAdapter,
  strategy: Awaited<ReturnType<typeof getStrategy>>,
  permissionPaths: string[],
  memberHomeDir: string | null,
): Promise<MemberMcpSyncOutcome> {
  const agentOs = (agent.os ?? 'linux') as 'linux' | 'macos' | 'windows';
  const shell = getAgentShell(agent);
  const exec = (cmd: string, t?: number) => strategy.execCommand(cmd, t);
  const workFolderFiles = permissionPaths.filter(p => !isHomeAnchored(p));
  // A remote member's per-dispatch session MCP config lives in the work
  // folder while a session runs: keep it out of `git status` (and out of a
  // role's `git add -A`). Listed before the sync so the recoverable
  // member-config error path below excludes it too.
  if (agent.agentType !== 'local' && provider.mcpConfigFlag) workFolderFiles.push(REMOTE_SESSION_MCP_FILE);
  let noMemberInstall = false;
  try {
    // A local claude member gets the member config per dispatch session
    // (--mcp-config), so no folder entry is written for it: the sync runs in
    // remove mode instead, pruning legacy entries and a folder entry an older
    // compose wrote for THIS member (so the human's own sessions in that
    // clone get their user-scope server back), and nothing else.
    let perFolder = perFolderMcpEntryNeeded(agent);
    if (provider.syncMemberMcpEntry) {
      // The member MCP wiring touches home-anchored files too (~/.claude.json,
      // agy/opencode global MCP configs), so resolve the home here when the
      // permission paths did not already need it.
      const homeDir = memberHomeDir ?? await getMemberHomeDir(agent);
      // A remote member with no apra-fleet MEMBER install (fleet_install
      // "skip", a full install, or none at all) has no server that would
      // accept ?member=<uuid>: write no entry there, and remove one an earlier
      // compose wrote for this member (any other apra-fleet entry, e.g. the
      // owner's full install, is left alone). The marker probe is built for
      // the member's own OS/shell. A failed probe keeps the previous behaviour.
      if (perFolder && agent.agentType !== 'local' && homeDir) {
        const { probeMemberInstallMarker } = await import('../services/member-fleet-install.js');
        const marker = await probeMemberInstallMarker(agent, homeDir, { exec: (_a, cmd, t) => exec(cmd, t) });
        if (marker.kind === 'absent') {
          perFolder = false;
          noMemberInstall = true;
        }
      }
      const result = await provider.syncMemberMcpEntry({
        agent,
        execCommand: exec,
        memberHomeDir: homeDir,
        agentOs,
        shell,
        transport: workspaceTrustTransportFor(agent, strategy),
        secretChannel: memberSecretFileChannelFor(agent),
        url: perFolder ? memberMcpUrl(agent) : null,
        // The member install's access secret: its server refuses a ?member=
        // session without it. Written only through file channels.
        ...(perFolder ? memberHeadersField(agent) : { removeOnlyOwnEntry: true }),
      });
      workFolderFiles.push(...result.workFolderFiles);
    }
    await ensureGitExcluded(exec, agent.workFolder, workFolderFiles, agentOs === 'windows', shell);
  } catch (e: any) {
    if (e instanceof MemberConfigError) {
      // Recoverable: the sync wrote NOTHING to the file it could not safely
      // edit. Record why on the member and let the rest of compose succeed.
      // Files compose DID write (permission configs) still stay out of `git status`.
      try { await ensureGitExcluded(exec, agent.workFolder, workFolderFiles, agentOs === 'windows', shell); } catch { /* best effort */ }
      recordFleetMcpStatus(agent.id, {
        state: 'unavailable',
        reason: e.reason,
        checkedAt: new Date().toISOString(),
        detail: e.message,
      });
      return {
        notEditedReason: e.reason,
        note: `Member MCP config NOT edited: ${e.filePath} is ${memberConfigWhy(e.reason)} (fleetMcp unavailable: ${e.reason}) -- ${e.message}`,
      };
    }
    return { failure: `[FAIL] Failed to write the apra-fleet member MCP entry on "${agent.friendlyName}" (${provider.name}): ${e?.message ?? String(e)}` };
  }
  if (noMemberInstall) {
    // register_member/update_member run compose BEFORE their fleet_install
    // step and do not show this note; their install step writes the entry once
    // the member install exists. So this only states the current state.
    return { note: 'Member MCP entry not written yet: the member has no apra-fleet member install now; the fleet_install "auto" step of register_member/update_member installs one and then writes the entry. Any entry an earlier compose wrote for this member was removed.' };
  }
  // Read the CURRENT record (the caller's agent object may predate it).
  const recorded = getAgent(agent.id)?.fleetMcp;
  if (recorded?.state === 'unavailable' && recorded.reason && COMPOSE_OWNED_FLEET_MCP_REASONS.has(recorded.reason)) {
    if (recorded.fleetInstalledAt) {
      // Keep the install stamp (the only "this fleet installed it" signal): record a
      // minimal, explicitly unverified, non-unavailable status carrying it.
      recordFleetMcpStatus(agent.id, {
        state: 'available',
        checkedAt: new Date().toISOString(),
        unverified: true,
        detail: 'stale compose status cleared; not yet re-probed',
        fleetInstalledAt: recorded.fleetInstalledAt,
      });
    } else {
      updateAgent(agent.id, { fleetMcp: undefined });
    }
    return {
      note: `fleetMcp: cleared the stale unavailable status (${recorded.reason}) -- the member MCP entry is now written; re-probe with member_detail refresh:true`,
    };
  }
  return {};
}

/** `{ headers }` for a member whose access secret is known, else nothing. */
function memberHeadersField(agent: Agent): { headers?: Record<string, string> } {
  const headers = memberMcpHeaders(agent);
  return headers ? { headers } : {};
}

/**
 * Write ONLY the member's per-folder apra-fleet MCP entry (?member=<uuid>) --
 * the same writer compose_permissions uses, without recomposing the permission
 * config files (a recompose would replace mid-sprint grants). Used by the
 * fleetMcp probe of register_member/update_member with fleet_install, so one
 * call ends with the entry in place before it is checked.
 *  - ok: the entry was written (or already up to date);
 *  - not ok, `reason` set: a member config it cannot safely edit (tracked,
 *    unparseable, unreadable) -- nothing was written to it;
 *  - not ok, no `reason`: a hard write failure.
 * Providers without a per-folder entry (no syncMemberMcpEntry) report ok and
 * write nothing. Never throws.
 */
export async function writeMemberMcpEntry(agent: Agent): Promise<{ ok: true } | { ok: false; reason?: string; detail: string }> {
  try {
    const provider = getProvider(agent.llmProvider);
    if (!provider.syncMemberMcpEntry) return { ok: true };
    const strategy = getStrategy(agent);
    const outcome = await syncMemberMcpConfig(agent, provider, strategy, [], null);
    if (outcome.failure) return { ok: false, detail: outcome.failure };
    if (outcome.notEditedReason) return { ok: false, reason: outcome.notEditedReason, detail: outcome.note ?? outcome.notEditedReason };
    return { ok: true };
  } catch (e: any) {
    return { ok: false, detail: `could not write the apra-fleet member MCP entry: ${e?.message ?? String(e)}` };
  }
}

/**
 * Removes exactly what compose_permissions wrote for `agent` under its CURRENT
 * (soon to be previous) provider -- the inverse of a compose, used by
 * update_member when a member switches provider:
 *  - the per-folder apra-fleet MCP entry (provider.syncMemberMcpEntry with
 *    url null), deepwiki and every other server untouched;
 *  - the top-level keys compose writes into each permission config file; a
 *    work-folder file left empty is deleted, a home-anchored file (e.g. agy's
 *    own project file) is only rewritten;
 *  - the .git/info/exclude lines compose added for its work-folder files.
 * Returns human-readable detail lines; throws on a failure so the caller can
 * surface it.
 */
export async function removeComposedMemberConfig(agent: Agent): Promise<string[]> {
  const provider = getProvider(agent.llmProvider);
  const strategy = getStrategy(agent);
  const agentOs = (agent.os ?? 'linux') as 'linux' | 'macos' | 'windows';
  const isWindows = agentOs === 'windows';
  const shell = getAgentShell(agent);
  const posix = isPosixShell(isWindows, shell);
  const exec = (cmd: string, t?: number) => strategy.execCommand(cmd, t);
  const details: string[] = [];

  let paths: string[] = [];
  try {
    paths = provider.permissionConfigPaths(agent);
  } catch {
    // e.g. an agy member that never got a project id: compose never wrote one.
    paths = [];
  }
  const memberHomeDir = (paths.some(isHomeAnchored) || provider.syncMemberMcpEntry)
    ? await getMemberHomeDir(agent)
    : null;

  // The keys compose writes, per file: union over both roles, with a non-empty
  // allow list so optional keys (e.g. copilot's tools) are included.
  const keysPerPath: Array<Set<string> | null> = paths.map(() => new Set<string>());
  for (const role of ['doer', 'reviewer'] as const) {
    const configs = provider.composePermissionConfig(role, ['Read'], agent, { memberHomeDir, warnings: [] });
    configs.forEach((cfg, i) => {
      if (isPlainObject(cfg)) {
        for (const k of Object.keys(cfg)) keysPerPath[i]?.add(k);
      } else {
        keysPerPath[i] = null; // whole-file (e.g. TOML) content
      }
    });
  }

  const workFolderFiles: string[] = [];
  for (let i = 0; i < paths.length; i++) {
    const rel = paths[i]!;
    const homeAnchored = isHomeAnchored(rel);
    if (!homeAnchored) workFolderFiles.push(rel);
    const absPath = resolveRemotePath(agent.workFolder, rel, isWindows, shell, memberHomeDir);
    const keys = keysPerPath[i];
    if (keys === null) {
      if (!homeAnchored && (await readMemberFile(exec, absPath, posix)).trim()) {
        await deleteMemberFile(exec, absPath, posix);
        details.push(`removed ${absPath}`);
      }
      continue;
    }
    const current = await readMemberJson(exec, absPath, posix);
    if (Object.keys(current).length === 0) continue;
    let changed = pruneLegacyMcpEntries(current);
    for (const k of keys ?? []) {
      if (k in current) { delete current[k]; changed = true; }
    }
    if (!changed) continue;
    if (Object.keys(current).length === 0 && !homeAnchored) {
      await deleteMemberFile(exec, absPath, posix);
      details.push(`removed ${absPath}`);
    } else {
      await writeMemberJson(exec, absPath, current, posix);
      details.push(`removed fleet permission keys from ${absPath}`);
    }
  }

  if (provider.syncMemberMcpEntry) {
    const result = await provider.syncMemberMcpEntry({
      agent,
      execCommand: exec,
      memberHomeDir,
      agentOs,
      shell,
      transport: workspaceTrustTransportFor(agent, strategy),
      secretChannel: memberSecretFileChannelFor(agent),
      url: null,
      // Only the entry fleet wrote for THIS member (?member=<uuid>): a human's
      // own apra-fleet entry for that folder is never removed.
      removeOnlyOwnEntry: true,
    });
    workFolderFiles.push(...result.workFolderFiles);
    details.push(result.detail);
  }
  await removeGitExcluded(exec, agent.workFolder, workFolderFiles, isWindows, shell);
  return details;
}

/** The hard member-MCP failure result: the permission files landed (and the
 *  ledger records them); only the member MCP entry is missing. */
function memberMcpFailureResult(failure: string, projectFolder: string | undefined): string {
  return `${failure}\n  The permission config files were written${projectFolder ? ' and recorded in the ledger' : ''}; the apra-fleet member MCP entry was NOT written.`;
}

/** Reads a claude member's <workFolder>/.claude/settings.local.json -- the
 *  file the grant path merges into. Missing or non-JSON content reads as an
 *  empty allow list. */
async function readClaudeSettingsLocal(agent: Agent, strategy: ReturnType<typeof getStrategy>, agentShell: MemberShell | undefined): Promise<any> {
  return (await readClaudeSettingsLocalState(agent, strategy, agentShell)).settings;
}

/** Why a claude member's settings.local.json cannot supply an existing allow
 *  list: no file (or an empty one), non-JSON content, or JSON without a
 *  permissions.allow array. */
type ClaudeSettingsGap = 'missing' | 'unparseable' | 'no_allow_list';

/** readClaudeSettingsLocal plus the reason the allow list is absent, so the
 *  grant path can tell "nothing to merge into" from "an existing list". */
async function readClaudeSettingsLocalState(agent: Agent, strategy: ReturnType<typeof getStrategy>, agentShell: MemberShell | undefined): Promise<{ settings: any; gap: ClaudeSettingsGap | null }> {
  const isWindowsAgent = (agent.os ?? 'linux') === 'windows';
  const absSettingsPath = resolveRemotePath(agent.workFolder, '.claude/settings.local.json', isWindowsAgent, agentShell);
  // Branched on the member's SHELL, not just its OS: a gitbash Windows
  // member cannot run Get-Content (apra-fleet-7dir.1.3).
  const readResult = isPosixShell(isWindowsAgent, agentShell)
    ? await strategy.execCommand(`cat ${quotePosixPath(absSettingsPath)} 2>/dev/null || echo "{}"`, LOCAL_FS_OP_TIMEOUT_MS)
    : await strategy.execCommand(`Get-Content -Raw ${quotePwshPath(absSettingsPath.replace(/\//g, '\\'))} -ErrorAction SilentlyContinue`, LOCAL_FS_OP_TIMEOUT_MS);
  const text = (readResult.stdout ?? '').trim();
  // A missing file reads as '{}' (POSIX fallback) or as nothing (PowerShell).
  if (text === '') return { settings: { permissions: { allow: [] } }, gap: 'missing' };
  try {
    const parsed = JSON.parse(text);
    if (isPlainObject(parsed) && Object.keys(parsed).length === 0) return { settings: parsed, gap: 'missing' };
    const hasAllow = isPlainObject(parsed) && isPlainObject((parsed as any).permissions) && Array.isArray((parsed as any).permissions.allow);
    return { settings: parsed, gap: hasAllow ? null : 'no_allow_list' };
  } catch {
    return { settings: { permissions: { allow: [] } }, gap: 'unparseable' };
  }
}

/** The given rules a claude member's settings.local.json allow list does not
 *  hold yet. Any read failure returns every rule (the caller then grants,
 *  which is additive); never throws. Lets a caller skip a grant that would
 *  only rewrite the file -- a grant also resets the deny list to the
 *  composed one. */
export async function missingClaudeAllowRules(agent: Agent, rules: string[]): Promise<string[]> {
  try {
    const current = await readClaudeSettingsLocal(agent, getStrategy(agent), getAgentShell(agent));
    const allow = new Set<string>(Array.isArray(current?.permissions?.allow) ? current.permissions.allow : []);
    return rules.filter(r => !allow.has(r));
  } catch {
    return [...rules];
  }
}

export async function composePermissions(input: ComposePermissionsInput): Promise<string> {
  const agentOrError = resolveMember(input.member_id, input.member_name);
  if (typeof agentOrError === 'string') return agentOrError;
  const agent = agentOrError as Agent;

  if (!input.role && !(input.tags && input.tags.length)) {
    return 'Provide at least one of role or tags to compose permissions.';
  }

  // Primary mode drives the base profile and the provider config. When both role
  // and tags are supplied, tags win (a doer/reviewer tag overrides role).
  const mode = resolvePrimaryMode(input.role, input.tags);

  const provider = getProvider(agent.llmProvider);
  const strategy = getStrategy(agent);

  // Dry run: the allow list a proactive compose would deliver (role/tags +
  // detected stacks + ledger when project_folder is given), with nothing
  // written to the member or the ledger. Callers derive their grant policy
  // from it (fleet-sprint's permission heal) instead of a hand-kept copy.
  if (input.dry_run && !input.grant?.length) {
    const profilesDirDry = findProfilesDir();
    const ledgerDry = input.project_folder ? loadLedger(input.project_folder) : { stacks: [], granted: [] };
    const stacksDry = await detectStacks(agent, input.project_folder ? path.basename(input.project_folder) : undefined);
    const allowDry = input.tags?.length
      ? composeFromTags(profilesDirDry, mode, input.tags, stacksDry, ledgerDry)
      : compose(profilesDirDry, mode, stacksDry, ledgerDry);
    return JSON.stringify({ dry_run: true, mode, stacks: stacksDry, allow: allowDry });
  }

  // Reactive grant mode -- validate dangerous grants FIRST before any member probe or command
  if (input.grant?.length) {
    const blocked = input.grant.filter(p => isNeverAutoGrant(p));
    if (blocked.length) {
      const kills = blocked.filter(p => isProcessKillGrant(p));
      const killNote = kills.length
        ? ` ${kills.join(', ')} ${kills.length === 1 ? 'is a process-killing command' : 'are process-killing commands'}: a member may share its host with the fleet server and other sprints, so a role must only stop processes it started, by the pid it recorded. The composed config also denies these commands; that reduces the risk but cannot rule it out while other interpreters are allowed.`
        : '';
      return `❌ Cannot auto-grant dangerous permissions: ${blocked.join(', ')}. Escalate to user.${killNote}`;
    }
  }

  // AGY: grants live in the member's own agy project file, which only exists
  // once the member has a verified project id. Provision it here when missing
  // (upgrade path for members registered before project binding) or when the
  // file is gone/corrupt -- never write grants anywhere else.
  let agyNote = '';
  if (provider.name === 'agy') {
    try {
      const ensured = await ensureAgyProject(agent);
      if (ensured.provisioned) {
        agyNote = `\n  AGY project: ${ensured.projectId} (created: ${ensured.provisioned.replace(/_/g, ' ')})`;
        if (ensured.modelWarning) agyNote += `\n  [WARN] ${ensured.modelWarning}`;
      }
    } catch (e: any) {
      return `[FAIL] Failed to provision the agy project for "${agent.friendlyName}": ${e?.message ?? String(e)}. No permissions were written.`;
    }
  }

  // The member's registered shell decides POSIX vs PowerShell command strings
  // for every config write below (apra-fleet-7dir.1.3).
  const agentShell = getAgentShell(agent);
  // Resolved once per call, in JavaScript, for any provider whose
  // permissionConfigPaths() are home-anchored ("~/..."). Cached per member by
  // getMemberHomeDir, and null for a member whose probe fails -- in which case
  // resolveRemotePath raises a ConfigDeliveryError rather than silently writing
  // a home-anchored file to the wrong place.
  const memberHomeDir = provider.permissionConfigPaths(agent).some(isHomeAnchored)
    ? await getMemberHomeDir(agent)
    : null;
  const profilesDir = findProfilesDir();
  const ledger = input.project_folder ? loadLedger(input.project_folder) : { stacks: [], granted: [] };

  // Reactive grant mode
  if (input.grant?.length) {
    // Expand co-occurrences
    const expanded = new Set(input.grant);
    for (const p of input.grant) {
      for (const co of CO_OCCURRENCE[p] ?? []) expanded.add(co);
    }

    let allow: string[];
    let reseedNote = '';
    const droppedGrants: string[] = [];

    if (provider.name === 'claude') {
      // Claude: read existing allow list and merge. Must read the SAME absolute
      // path deliverConfigFile will write below -- deepMerge overwrites arrays
      // wholesale (see deepMerge doc comment), so an `allow` computed from the
      // wrong file here would silently discard every pre-existing grant in the
      // real settings.local.json once the write lands at the correct path.
      const { settings: current, gap } = await readClaudeSettingsLocalState(agent, strategy, agentShell);
      let existingAllow: Set<string>;
      if (gap) {
        // No existing allow list to merge into: merging only the grants would
        // silently strip the member's base role profile. Seed from the same
        // compose the proactive path delivers, then merge the grants.
        const seedStacks = await detectStacks(agent, input.project_folder ? path.basename(input.project_folder) : undefined);
        const seedAllow = input.tags?.length
          ? composeFromTags(profilesDir, mode, input.tags, seedStacks, ledger, droppedGrants)
          : compose(profilesDir, mode, seedStacks, ledger, droppedGrants);
        existingAllow = new Set<string>(seedAllow);
        const cause = gap === 'missing' ? 'settings.local.json is missing or empty'
          : gap === 'unparseable' ? 'settings.local.json is not valid JSON'
          : 'settings.local.json has no permissions.allow list';
        reseedNote = `\n  Base profile re-seeded (${mode}, cause: ${gap}): ${cause}, so the ${mode === 'doer' ? 'base-dev' : 'base-reviewer'} role profile (${seedAllow.length} rules) was written together with the grants.`;
      } else {
        existingAllow = new Set<string>(current?.permissions?.allow ?? []);
      }
      for (const p of expanded) existingAllow.add(p);
      allow = withoutProcessKillGrants(existingAllow, droppedGrants);
    } else {
      // Non-Claude: include the role's base profile so reactive grants never strip
      // baseline developer or reviewer permissions.
      const baseName = mode === 'doer' ? 'base-dev' : 'base-reviewer';
      const base = loadProfile(profilesDir, baseName);
      const basePerms = new Set<string>(base?.permissions?.allow ?? []);
      for (const p of expanded) basePerms.add(p);
      allow = withoutProcessKillGrants(basePerms, droppedGrants);
    }

    let deliveryWarnings: string[] = [];
    if (provider.preparePermissionsDelivery) {
      const warns = await provider.preparePermissionsDelivery(agent, (cmd, t) => strategy.execCommand(cmd, t), memberHomeDir, agent.os ?? 'linux', agentShell);
      if (Array.isArray(warns) && warns.length > 0) {
        deliveryWarnings = warns;
      }
    }
    const composeWarnings: string[] = [];
    const configs = provider.composePermissionConfig(mode, allow, agent, { memberHomeDir, warnings: composeWarnings });
    deliveryWarnings = [...deliveryWarnings, ...droppedKillGrantsWarning(droppedGrants), ...composeWarnings];
    const paths = provider.permissionConfigPaths(agent);
    // A grant ADDS to what the member already has. Claude's allow list was
    // merged above; agy's rules are unioned into the project file's existing
    // allow/deny arrays instead of replacing them (a plain deepMerge would
    // overwrite the arrays with just the granted rules).
    const unionArrays = provider.name === 'agy';
    try {
      for (let i = 0; i < paths.length; i++) {
        await deliverConfigFile(strategy, agent.os ?? 'linux', agent.workFolder, paths[i], configs[i], agentShell, memberHomeDir, { unionArrays });
      }
    } catch (e) {
      if (e instanceof ConfigDeliveryError) {
        // Delivery did not verifiably land -- surface the failure and do NOT
        // touch the ledger or report a successful grant (apra-fleet-k4sc).
        return `❌ Failed to persist permissions to ${e.filePath} on "${agent.friendlyName}" (${provider.name}): ${e.message}`;
      }
      throw e;
    }
    // Update the ledger with exactly what was written: reached only when every
    // permission config file verifiably landed, and BEFORE the member MCP
    // sync, so a sync failure can neither drop a grant that is already on disk
    // from the ledger nor make the ledger claim anything the sync did not write
    // (the ledger records permission grants only, never the MCP entry).
    if (input.project_folder) {
      const reason = input.grant_reason ?? 'granted mid-sprint';
      const date = new Date().toISOString().slice(0, 10);
      for (const p of expanded) {
        if (!ledger.granted.some(e => e.permission === p)) {
          ledger.granted.push({ permission: p, reason, date });
        }
      }
      saveLedger(input.project_folder, ledger);
    }

    const memberMcp = await syncMemberMcpConfig(agent, provider, strategy, paths, memberHomeDir);
    if (memberMcp.failure) return memberMcpFailureResult(memberMcp.failure, input.project_folder);

    // apra-fleet-eft.40.2: self-healing -- repair workspace trust on EVERY
    // compose_permissions run (a member registered before this fix, or one whose
    // trust was never seeded, gets fixed the next time permissions are composed).
    await seedWorkspaceTrust(agent, strategy, 'compose_permissions');

    const warningsBlock = deliveryWarnings.length > 0 ? `\n  Warnings:\n    ${deliveryWarnings.join('\n    ')}` : '';
    const memberMcpLine = memberMcp.note ? `\n  ${memberMcp.note}` : '';
    return `✅ Granted ${[...expanded].length} permissions on "${agent.friendlyName}" (${provider.name}):\n  ${[...expanded].join('\n  ')}${agyNote}${reseedNote}${memberMcpLine}${warningsBlock}`;
  }

  // Proactive compose mode
  const projectSubdir = input.project_folder ? path.basename(input.project_folder) : undefined;
  const stacks = await detectStacks(agent, projectSubdir);

  const droppedGrants: string[] = [];
  const allow = input.tags?.length
    ? composeFromTags(profilesDir, mode, input.tags, stacks, ledger, droppedGrants)
    : compose(profilesDir, mode, stacks, ledger, droppedGrants);

  let deliveryWarnings: string[] = [];
  if (provider.preparePermissionsDelivery) {
    const warns = await provider.preparePermissionsDelivery(agent, (cmd, t) => strategy.execCommand(cmd, t), memberHomeDir, agent.os ?? 'linux', agentShell);
    if (Array.isArray(warns) && warns.length > 0) {
      deliveryWarnings = warns;
    }
  }
  const composeWarnings: string[] = [];
  const configs = provider.composePermissionConfig(mode, allow, agent, { memberHomeDir, warnings: composeWarnings });
  deliveryWarnings = [...deliveryWarnings, ...droppedKillGrantsWarning(droppedGrants), ...composeWarnings];
  const paths = provider.permissionConfigPaths(agent);

  try {
    for (let i = 0; i < paths.length; i++) {
      await deliverConfigFile(strategy, agent.os ?? 'linux', agent.workFolder, paths[i], configs[i], agentShell, memberHomeDir);
    }
  } catch (e) {
    if (e instanceof ConfigDeliveryError) {
      // Delivery did not verifiably land -- surface the failure and do NOT
      // update the ledger stacks or report success (apra-fleet-k4sc).
      return `❌ Failed to persist permissions to ${e.filePath} on "${agent.friendlyName}" (${provider.name}): ${e.message}`;
    }
    throw e;
  }
  // Update ledger stacks: only reached when every permission config file
  // verifiably landed, and before the member MCP sync (see the grant path).
  if (input.project_folder) {
    ledger.stacks = stacks;
    saveLedger(input.project_folder, ledger);
  }

  const memberMcp = await syncMemberMcpConfig(agent, provider, strategy, paths, memberHomeDir);
  if (memberMcp.failure) return memberMcpFailureResult(memberMcp.failure, input.project_folder);

  // apra-fleet-eft.40.2: self-healing -- repair workspace trust on EVERY
  // compose_permissions run (a member registered before this fix, or one whose
  // trust was never seeded, gets fixed the next time permissions are composed).
  await seedWorkspaceTrust(agent, strategy, 'compose_permissions');

  const customTags = (input.tags ?? []).filter(t => t !== 'doer' && t !== 'reviewer');
  const tagsLine = customTags.length ? `\n  Tags: ${customTags.join(', ')}` : '';
  const warningsBlock = deliveryWarnings.length > 0 ? `\n  Warnings:\n    ${deliveryWarnings.join('\n    ')}` : '';
  const memberMcpLine = memberMcp.note ? `\n  ${memberMcp.note}` : '';
  return `✅ Permissions composed for "${agent.friendlyName}" (${mode}, ${provider.name}):\n  Stacks: ${stacks.join(', ') || 'none detected'}${tagsLine}\n  Config: ${paths.join(', ')}\n  Ledger grants: ${ledger.granted.length}${agyNote}${memberMcpLine}${warningsBlock}`;
}
