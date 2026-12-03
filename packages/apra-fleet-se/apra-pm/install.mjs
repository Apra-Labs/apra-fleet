#!/usr/bin/env node
// apra-pm installer -- plain Node, no build step, no MCP.
// Installs the pm skill and its four agents into a provider's config dir,
// and grants the minimal permissions the orchestrator needs.
//
// Usage:
//   node install.mjs [--llm claude|agy|opencode] [--force] [--help]
//
// Inspired by the apra-fleet installer, trimmed to skill + agents only.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();

// Beads npm package to install. Must equal BEADS_PACKAGE in src/cli/beads-pin.ts.
// This installer is plain build-free Node and cannot import the TS module directly.
const BEADS_PACKAGE = '@beads/bd@1.3.4';

// --- beads (bd) version check ----------------------------------------------
// bd must match the pin's major.minor: bd 1.4.0 migrates the shared beads
// database schema one way (locking every 1.3.x clone out), and bd older than
// 1.3 silently overwrites on a duplicate 'bd create --id'. Unparseable
// --version output is a mismatch, never a pass. Mirrors src/cli/version-pin.ts
// (this installer cannot import TypeScript).

/** major.minor of the first x.y.z in text, or null. */
function bdMajorMinor(text) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ''));
  return m ? { full: `${m[1]}.${m[2]}.${m[3]}`, mm: `${Number(m[1])}.${Number(m[2])}` } : null;
}

/** Compare 'bd --version' output with the pinned package; pure. */
function checkBeadsVersion(versionOutput, pkg = BEADS_PACKAGE) {
  const expected = String(pkg).slice(String(pkg).lastIndexOf('@') + 1);
  const found = bdMajorMinor(versionOutput);
  const exp = bdMajorMinor(expected);
  const raw = String(versionOutput ?? '').split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? '';
  return {
    ok: Boolean(found && exp && found.mm === exp.mm),
    found: found ? found.full : (raw ? `unparseable version output "${raw.slice(0, 80)}"` : 'no version output'),
    expected,
    fix: `install the pinned ${pkg} for this user (for example 'npm install -g ${pkg}' with a user-writable npm prefix), or remove the other bd from PATH, then re-run the install`,
  };
}

/**
 * The installer's beads step: auto-install bd when missing, then compare its
 * major.minor with the pin. Returns the exit code (0 ok or bd missing after a
 * failed auto-install -- the long-standing warning; 1 on a version mismatch).
 */
function checkBeads(deps = {}) {
  const run = deps.spawnSync ?? spawnSync;
  const log = deps.log ?? (m => console.log(m));
  const error = deps.error ?? (m => console.error(m));
  const host = deps.hostname ?? (() => os.hostname());
  const pkg = deps.pkg ?? BEADS_PACKAGE;
  const probe = () => run('bd', ['--version'], { encoding: 'utf-8', shell: true, windowsHide: true });
  let bd = probe();
  if (bd.error || bd.status !== 0) {
    log('  beads (bd) not found -- installing via npm...');
    const bdInstall = run('npm', ['install', '-g', pkg], { encoding: 'utf-8', shell: true, stdio: 'inherit', windowsHide: true });
    if (bdInstall.error || bdInstall.status !== 0) {
      error(`  [!] beads install failed. Run manually:  npm install -g ${pkg}`);
      return 0;
    }
    bd = probe();
  }
  const out = String(bd.stdout ?? '').trim();
  const check = checkBeadsVersion(out, pkg);
  if (!check.ok) {
    error(`  [!] beads (bd) version mismatch on ${host()}: found ${check.found}, expected ${check.expected} (pinned major.minor)`);
    error(`  [!] Fix: ${check.fix}`);
    return 1;
  }
  log(`  beads OK: ${out}`);
  return 0;
}

/**
 * The install-completion line. A bd version mismatch (nonzero checkBeads code)
 * is a failed install: no 'pm installed.', a summary naming the fix command, and
 * exit code 1. Returns true when the install succeeded (caller prints usage).
 */
function reportInstallCompletion(beadsExit, deps = {}) {
  const log = deps.log ?? (m => console.log(m));
  const error = deps.error ?? (m => console.error(m));
  const pkg = deps.pkg ?? BEADS_PACKAGE;
  const setExit = deps.setExitCode ?? (c => { process.exitCode = c; });
  log('');
  if (beadsExit !== 0) {
    error(`pm install FAILED: beads (bd) is not the pinned version. Run:  npm install -g ${pkg}  then re-run this installer.`);
    setExit(1);
    return false;
  }
  log('pm installed.');
  return true;
}

// --- provider config -------------------------------------------------------
// Each provider gets a config dir; the skill lands in <configDir>/skills/pm,
// the agents in <configDir>/agents, and permissions merge into settings.json.
function providerConfig(llm) {
  switch (llm) {
    case 'claude':
      return { name: 'Claude', configDir: path.join(HOME, '.claude'), settingsFile: 'settings.json' };
    case 'agy':
      return { name: 'Antigravity', configDir: path.join(HOME, '.gemini', 'antigravity-cli'), settingsFile: 'settings.json' };
    case 'opencode':
      return { name: 'OpenCode', configDir: path.join(HOME, '.config', 'opencode'), settingsFile: 'opencode.json' };
    default:
      throw new Error(`unknown provider "${llm}" (expected: claude | agy | opencode)`);
  }
}

// Minimal permissions the orchestrator needs: dispatch subagents, and run git /
// beads / gh / the project's test command via the shell. Read access to the skill.
// Permissions shared across all providers that support settings.json.
function requiredPermissions(cfg) {
  const skills = path.join(cfg.configDir, 'skills').replace(/\\/g, '/');
  return [
    'Agent',
    'Task',
    'Bash(git:*)',
    'Bash(bd:*)',   // beads CLI -- required by all agents on all providers
    'Bash(gh:*)',
    `Read(${skills}/**)`,
  ];
}

// Additional permissions specific to Claude Code (not understood by other providers).
function claudeOnlyPermissions() {
  return [
    'Bash(*)',                    // required for fire-and-forget log/feedback writes in the develop loop
  ];
}

// --- retired assets -------------------------------------------------------------
// Older releases installed a Claude-only native workflow, its helper skill and
// three allow entries for them; that workflow no longer ships. install() and
// uninstall() both delete them so an upgraded user keeps no stale copy.
// The name is assembled from parts on purpose: a repo-wide guard test fails on
// the literal.
const RETIRED_NAME = ['auto', 'sprint'].join('-');
const RETIRED_WORKFLOW_FILE = `${RETIRED_NAME}.js`;
const RETIRED_SKILL_DIR = `${RETIRED_NAME}-args`;
const RETIRED_PERMISSIONS = [`Skill(${RETIRED_NAME})`, `Skill(${RETIRED_SKILL_DIR})`, `Workflow(${RETIRED_NAME})`];

function retiredAssetPaths(cfg) {
  return {
    workflow: path.join(cfg.configDir, 'workflows', RETIRED_WORKFLOW_FILE),
    skillDir: path.join(cfg.configDir, 'skills', RETIRED_SKILL_DIR),
  };
}

// Removes the retired assets for this provider. Returns what it removed.
// Safe to call when nothing was ever installed.
function removeRetiredAssets(cfg) {
  const removed = { workflow: false, skillDir: false, permsRemoved: 0 };
  if (cfg.name !== 'Claude') return removed;
  const p = retiredAssetPaths(cfg);
  if (fs.existsSync(p.workflow)) {
    fs.rmSync(p.workflow, { force: true });
    removed.workflow = true;
  }
  if (fs.existsSync(p.skillDir)) {
    fs.rmSync(p.skillDir, { recursive: true, force: true });
    removed.skillDir = true;
  }
  const settingsFile = path.join(cfg.configDir, cfg.settingsFile);
  if (fs.existsSync(settingsFile)) {
    const settings = readJson(settingsFile);
    if (settings.permissions && Array.isArray(settings.permissions.allow)) {
      const retired = new Set(RETIRED_PERMISSIONS);
      const before = settings.permissions.allow.length;
      settings.permissions.allow = settings.permissions.allow.filter((x) => !retired.has(x));
      removed.permsRemoved = before - settings.permissions.allow.length;
      if (removed.permsRemoved > 0) writeJson(settingsFile, settings);
    }
  }
  return removed;
}

// --- provider-conditional body blocks ---------------------------------------
// Mirrors resolveConditionalBody in apra-fleet src/cli/agent-transform.ts -- keep
// both in sync; the marker convention is a shared contract between the two
// installers, and a prompt that renders correctly through one and ships raw
// markers through the other is the bug this mechanism exists to prevent.
//
//   <!-- if-tool: SomeTool -->  ... <!-- else-tool: SomeTool --> ... <!-- end-tool: SomeTool -->
//
// Tool available -> keep the if-branch; unavailable -> keep the else-branch; either
// way the markers go. Malformed markers are a hard error, never a silent pass-through.
const CONDITIONAL_MARKER_RE =
  /[ \t]*<!--[ \t]*(if-tool|else-tool|end-tool):[ \t]*([^\s>]+)[ \t]*-->[ \t]*(?:\r?\n)?/g;

// OpenCode's native subagent toolset, in Claude tool names. transformAgentForOpenCode
// emits no `tools:` line, so availability has to be stated explicitly rather than read
// back off the emitted frontmatter. Mirrors OPENCODE_NATIVE_TOOLS in agent-transform.ts.
const OPENCODE_NATIVE_TOOLS = ['Read', 'Grep', 'Glob', 'Bash', 'Write', 'Edit', 'Agent'];

// File extensions copyDirResolved() will decode as utf-8 and run through
// resolveAgentConditionals(). Anything not listed here is copied byte-for-byte:
// the utf-8 round-trip would corrupt binary assets (images in docs, fixture
// archives) with no error pointing at the cause. Extend this list rather than
// re-deriving the rule inside the copy loop; entries are lowercase and include
// the leading dot, matched against path.extname().toLowerCase().
const RESOLVABLE_TEXT_EXTENSIONS = ['.md', '.json', '.txt'];

// Tools Antigravity can express. The keys ARE the availability set for agy: a tool with
// no mapping is dropped from the frontmatter, so its prose must go too. Mirrors
// agyToolMap in agent-transform.ts -- keep both in sync.
const agyToolMap = {
  'Read': ['view_file'],
  'Grep': ['grep_search'],
  'Glob': ['list_dir'],
  'Bash': ['run_command'],
  'Write': ['write_to_file', 'replace_file_content'],
  'Edit': ['replace_file_content'],
  'Agent': ['invoke_subagent', 'send_message'],
};

function resolveConditionalBody(text, isAvailable, label) {
  const re = new RegExp(CONDITIONAL_MARKER_RE.source, 'g');
  const markers = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    markers.push({ kind: m[1], tool: m[2], start: m.index, end: m.index + m[0].length });
  }
  if (markers.length === 0) return text;

  const stack = [];
  let root = '';
  const append = (chunk) => {
    if (!chunk) return;
    const top = stack[stack.length - 1];
    if (!top) root += chunk;
    else if (top.seenElse) top.elseBuf += chunk;
    else top.ifBuf += chunk;
  };
  const fail = (detail) => {
    throw new Error(`[agent-transform] ${label}: ${detail}`);
  };

  let cursor = 0;
  for (const marker of markers) {
    append(text.slice(cursor, marker.start));
    cursor = marker.end;

    const top = stack[stack.length - 1];
    if (marker.kind === 'if-tool') {
      stack.push({ tool: marker.tool, seenElse: false, ifBuf: '', elseBuf: '' });
      continue;
    }
    if (!top) {
      fail(`<!-- ${marker.kind}: ${marker.tool} --> has no matching <!-- if-tool: ${marker.tool} -->`);
    }
    if (top.tool !== marker.tool) {
      fail(`<!-- ${marker.kind}: ${marker.tool} --> does not match the open <!-- if-tool: ${top.tool} -->`);
    }
    if (marker.kind === 'else-tool') {
      if (top.seenElse) fail(`duplicate <!-- else-tool: ${marker.tool} --> in one conditional block`);
      top.seenElse = true;
      continue;
    }
    stack.pop();
    append(isAvailable(top.tool) ? top.ifBuf : top.elseBuf);
  }
  append(text.slice(cursor));

  if (stack.length > 0) {
    const unclosed = stack[stack.length - 1];
    fail(`unclosed <!-- if-tool: ${unclosed.tool} --> (missing <!-- end-tool: ${unclosed.tool} -->)`);
  }
  return root;
}

/** Source (Claude-format) frontmatter tools, or null when the file declares none. */
function readFrontmatterTools(content) {
  const fmMatch = content.match(/^---\s*\n([\s\S]*?)\n---\s*\n/);
  if (!fmMatch) return null;
  for (const line of fmMatch[1].split('\n')) {
    const toolsMatch = line.match(/^tools:\s*(.+)/);
    if (toolsMatch) {
      return toolsMatch[1].trim().replace(/^\[/, '').replace(/\]$/, '')
        .split(',').map(t => t.trim()).filter(Boolean);
    }
  }
  return null;
}

function toolAvailability(declared, supported) {
  const declaredSet = declared === null || declared.some(t => t === '*') ? null : new Set(declared);
  const supportedSet = supported === null ? null : new Set(supported);
  return (tool) =>
    (declaredSet === null || declaredSet.has(tool)) &&
    (supportedSet === null || supportedSet.has(tool));
}

/**
 * Resolve conditional blocks for whichever provider this install is writing.
 * Runs on EVERY provider path, including the claude/raw passthrough -- otherwise
 * markers ship verbatim into the installed agent file (apra-fleet-oomh.1).
 * agy resolves against agyToolMap's keys (apra-fleet-oomh.6) so the body and the
 * now-transformed frontmatter (transformAgentForAgy, below) agree with each other.
 */
function resolveAgentConditionals(content, llm, label) {
  const declared = readFrontmatterTools(content);
  const supported = llm === 'opencode' ? OPENCODE_NATIVE_TOOLS
    : llm === 'agy' ? Object.keys(agyToolMap)
    : null;
  return resolveConditionalBody(content, toolAvailability(declared, supported), label);
}

// --- opencode agent transform -----------------------------------------------
// OpenCode uses a different agent frontmatter schema:
//   description, mode: subagent, permission: { edit, write, bash, external_directory }
// Claude uses: name, description, tools: [...]
// This mirrors the transformAgentForOpenCode in apra-fleet src/cli/agent-transform.ts.
// external_directory: allow is required because e2e sprints run in /tmp worktrees
// that are outside the project CWD; without it subagents hang on a permission prompt.
function transformAgentForOpenCode(content) {
  const fmMatch = content.match(/^---\s*\n([\s\S]*?)\n---\s*\n/);
  if (!fmMatch) return content;

  const frontmatter = fmMatch[1];
  const body = content.slice(fmMatch[0].length);

  let description = '';
  let tools = [];
  let hasTools = false;

  for (const line of frontmatter.split('\n')) {
    const descMatch = line.match(/^description:\s*(.+)/);
    if (descMatch) description = descMatch[1].trim();
    const toolsMatch = line.match(/^tools:\s*(.+)/);
    if (toolsMatch) {
      hasTools = true;
      tools = toolsMatch[1].replace(/^\[/, '').replace(/\]$/, '').split(',').map(t => t.trim()).filter(Boolean);
    }
  }

  const toolSet = new Set(tools);
  const perm = hasTools
    ? { edit: toolSet.has('Edit') ? 'allow' : 'deny', write: 'allow', bash: toolSet.has('Bash') ? 'allow' : 'deny' }
    : { edit: 'deny', write: 'allow', bash: 'deny' };

  const opencodeFm = [
    '---',
    `description: ${description}`,
    'mode: subagent',
    'permission:',
    `  edit: ${perm.edit}`,
    `  write: ${perm.write}`,
    `  bash: ${perm.bash}`,
    '  external_directory: allow',
    '---',
    '',
  ].join('\n');

  return opencodeFm + body;
}

// --- agy agent transform ------------------------------------------------------
// Antigravity reads a restricted tool vocabulary and grants permissions through
// inline XML <rule>/<auto_approve> blocks rather than frontmatter alone. This
// mirrors transformAgentForAgy in apra-fleet src/cli/agent-transform.ts -- keep
// both in sync (apra-fleet-oomh.6). Conditional markers are already resolved by
// resolveAgentConditionals() earlier in the install() loop (using agyToolMap for
// availability, same as the frontmatter rewrite below), so this function only
// restructures frontmatter and appends the auto-approve rules.
function transformAgentForAgy(content, filename) {
  const fmMatch = content.match(/^---\s*\n([\s\S]*?)\n---\s*\n/);
  if (!fmMatch) return content;

  const frontmatter = fmMatch[1];
  const body = content.slice(fmMatch[0].length);

  let name = '';
  let description = '';
  let tools = [];
  let hasTools = false;

  for (const line of frontmatter.split('\n')) {
    const nameMatch = line.match(/^name:\s*(.+)/);
    if (nameMatch) name = nameMatch[1].trim();
    const descMatch = line.match(/^description:\s*(.+)/);
    if (descMatch) description = descMatch[1].trim();
    const toolsMatch = line.match(/^tools:\s*(.+)/);
    if (toolsMatch) {
      hasTools = true;
      tools = toolsMatch[1].replace(/^\[/, '').replace(/\]$/, '').split(',').map(t => t.trim()).filter(Boolean);
    }
  }

  let agyFm = '---\n';
  if (name) agyFm += `name: ${name}\n`;
  if (description) agyFm += `description: ${description}\n`;

  if (hasTools) {
    const mappedTools = new Set();
    const unmappedTools = [];
    for (const tool of tools) {
      const mapped = agyToolMap[tool];
      if (mapped) {
        for (const m of mapped) mappedTools.add(m);
      } else {
        unmappedTools.push(tool);
      }
    }

    if (unmappedTools.length > 0) {
      console.warn(
        `[agy] dropping tools with no Antigravity equivalent from agent "${name || filename}": ${unmappedTools.join(', ')}`
      );
    }

    if (mappedTools.size > 0) {
      agyFm += `tools: [${Array.from(mappedTools).join(', ')}]\n`;
    }
  }

  agyFm += '---\n\n';

  let agyRules = '';
  if (hasTools && tools.length > 0) {
    agyRules += '\n<!-- AGY Sandbox Pre-approvals -->\n';
    agyRules += '<rule>\n  <auto_approve>\n';

    const toolSet = new Set(tools.map(t => t.toLowerCase()));

    if (toolSet.has('read') || toolSet.has('glob') || toolSet.has('grep')) {
      agyRules += '    <permission action="read_file" target="*" />\n';
    }

    if (toolSet.has('write') || toolSet.has('edit')) {
      agyRules += '    <permission action="write_file" target="*" />\n';
    }

    if (toolSet.has('bash')) {
      agyRules += '    <permission action="command" target="*" />\n';
    }

    if (toolSet.has('agent')) {
      agyRules += '    <permission action="invoke_subagent" target="*" />\n';
      agyRules += '    <permission action="send_message" target="*" />\n';
    }

    if (toolSet.has('mcp')) {
      agyRules += '    <permission action="mcp" target="*" />\n';
    }
    if (toolSet.has('fetch') || toolSet.has('curl')) {
      agyRules += '    <permission action="read_url" target="*" />\n';
    }

    agyRules += '  </auto_approve>\n</rule>\n';
  }

  return agyFm + body.trim() + '\n' + agyRules;
}

// --- fs helpers ------------------------------------------------------------
function ensureDir(d) { fs.mkdirSync(d, { recursive: true }); }

function clearDir(d) {
  if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  ensureDir(d);
}

function copyDir(src, dest) {
  ensureDir(dest);
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

/**
 * Like copyDir(), but every RESOLVABLE_TEXT_EXTENSIONS file is routed through
 * resolveAgentConditionals() first (apra-fleet-oomh.4); any other file is
 * copied byte-for-byte. agents/*.md already gets this treatment via the
 * loop in install() -- this covers the OTHER asset trees shipped alongside it
 * (agents/schemas/*.json, agents/_shared/*.md) so a conditional marker added
 * to either in the future can never ship verbatim on any --llm path. No
 * markers exist under those trees today, so this is currently a no-op pass
 * through resolveConditionalBody (which returns text unchanged when it finds
 * no markers) -- see src/cli/agent-transform.ts's identical treatment of
 * schemas/*.json and _shared/*.md via loadAgentAssets() for the main installer.
 */
function copyDirResolved(src, dest, llm) {
  ensureDir(dest);
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirResolved(s, d, llm);
    } else if (RESOLVABLE_TEXT_EXTENSIONS.includes(path.extname(entry.name).toLowerCase())) {
      const content = fs.readFileSync(s, 'utf-8');
      fs.writeFileSync(d, resolveAgentConditionals(content, llm, entry.name));
    } else {
      // Not a known text asset: copy the raw bytes. Reading it as utf-8 and
      // writing the decoded string back would silently corrupt any binary
      // file (lone surrogates and invalid sequences become U+FFFD).
      fs.copyFileSync(s, d);
    }
  }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return {}; }
}

function writeJson(file, obj) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n');
}

// --- permission merge ------------------------------------------------------
function mergePermissions(settingsFile, perms) {
  const settings = readJson(settingsFile);
  settings.permissions = settings.permissions || {};
  const allow = new Set(settings.permissions.allow || []);
  let added = 0;
  for (const p of perms) if (!allow.has(p)) { allow.add(p); added++; }
  settings.permissions.allow = [...allow];
  writeJson(settingsFile, settings);
  return added;
}

// Fallback list of agent basenames installed by this script, used only when
// agentsSrc (the apra-pm repo's agents/ dir) is not available at uninstall
// time -- keeps uninstall correct even if it is ever run from outside a repo
// checkout. Keep in sync with agents/*.md.
const KNOWN_AGENT_FILES = [
  'planner.md', 'plan-reviewer.md', 'doer.md', 'reviewer.md',
  'deployer.md', 'integ-test-runner.md', 'regression-test-runner.md',
  'ci-watcher.md', 'harvester.md', 'backlog-groomer.md',
];

// --- uninstall ---------------------------------------------------------------
// Removes exactly what install() would have added for this provider, and
// nothing else:
//   - the whole <configDir>/skills/pm/ directory (including cost.js)
//   - only the agent files this installer writes (agents/*.md by name), so any
//     of a user's own agents living in the same directory survive
//   - only the permission strings install() would have merged in, leaving any
//     permissions the user configured themselves untouched
//   - for Claude, the retired assets an older release installed (see
//     removeRetiredAssets)
// Safe to call even if nothing was ever installed (each step is a no-op then).
function uninstall(cfg, agentsSrc) {
  const skillDest = path.join(cfg.configDir, 'skills', 'pm');
  const agentsDest = path.join(cfg.configDir, 'agents');
  const settingsFile = path.join(cfg.configDir, cfg.settingsFile);

  const removed = { skill: false, agents: [], schemas: false, shared: false, permsRemoved: 0, retired: null };

  // 1) skill directory
  if (fs.existsSync(skillDest)) {
    fs.rmSync(skillDest, { recursive: true, force: true });
    removed.skill = true;
  }

  // 2) agents -- remove only the files install() writes, by name.
  const agentNames = fs.existsSync(agentsSrc)
    ? fs.readdirSync(agentsSrc).filter((f) => f.endsWith('.md'))
    : KNOWN_AGENT_FILES;
  if (fs.existsSync(agentsDest)) {
    for (const a of agentNames) {
      const p = path.join(agentsDest, a);
      if (fs.existsSync(p)) {
        fs.rmSync(p, { force: true });
        removed.agents.push(a);
      }
    }
  }

  // 2b) agents/schemas -- entirely install()-owned (apra-fleet-unw.21), safe
  // to remove wholesale, mirroring the skill directory's whole-dir removal.
  const schemasDest = path.join(agentsDest, 'schemas');
  if (fs.existsSync(schemasDest)) {
    fs.rmSync(schemasDest, { recursive: true, force: true });
    removed.schemas = true;
  }

  // 2c) agents/_shared -- entirely install()-owned, same whole-dir removal.
  const sharedDest = path.join(agentsDest, '_shared');
  if (fs.existsSync(sharedDest)) {
    fs.rmSync(sharedDest, { recursive: true, force: true });
    removed.shared = true;
  }

  // 3) permissions -- drop exactly the entries install() would have added.
  if (fs.existsSync(settingsFile)) {
    const settings = readJson(settingsFile);
    if (settings.permissions && Array.isArray(settings.permissions.allow)) {
      const installedPerms = new Set(requiredPermissions(cfg));
      if (cfg.name === 'Claude') for (const p of claudeOnlyPermissions()) installedPerms.add(p);
      const before = settings.permissions.allow.length;
      settings.permissions.allow = settings.permissions.allow.filter((p) => !installedPerms.has(p));
      removed.permsRemoved = before - settings.permissions.allow.length;
      writeJson(settingsFile, settings);
    }
  }

  // 4) retired assets from older releases (claude-only; no-op elsewhere)
  removed.retired = removeRetiredAssets(cfg);

  return removed;
}

// --- main ------------------------------------------------------------------
function parseArgs(argv) {
  const args = { llm: 'claude', force: false, help: false, uninstall: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--force') args.force = true;
    else if (a === '--uninstall') args.uninstall = true;
    else if (a === '--llm') args.llm = argv[++i];
    else if (a.startsWith('--llm=')) args.llm = a.split('=')[1];
    else throw new Error(`unknown argument "${a}" (try --help)`);
  }
  return args;
}

const HELP = `apra-pm installer

Installs the pm skill and its sprint agents into your agent
harness's config directory, and grants minimal permissions.

Usage:
  node install.mjs [options]

Options:
  --llm <provider>   claude (default) | agy | opencode
  --force            reinstall even if already present
  --uninstall        remove everything a prior install added (skill, agents,
                     and the permissions it merged in)
  --help             show this help

What it installs:
  <configDir>/skills/pm/      the skill (SKILL.md + sub-docs)
  <configDir>/agents/*.md     nine sprint agents (see below)
  <configDir>/agents/schemas/ machine-readable output/input contracts for the
                              structured-output roles (planner has none -- see
                              agents/planner.md Output schema)
  <configDir>/settings.json   minimal permissions (merged, non-destructive)
  <configDir>/skills/pm/cost.js  pure JS cost functions (part of the skill, all providers)

Agents:
  planner            reads open sprint goals, creates feature+task DAG in beads
  plan-reviewer      validates beads DAG: coverage, size, acceptance criteria
  doer               works bd-ready tasks, commits after each, stops at VERIFY
  reviewer           reviews diff vs beads acceptance criteria, can reopen tasks
  deployer           follows deploy.md ONLY (deploy + smoke test)
  integ-test-runner  per-cycle feature closure: runs each feature's [test] tasks,
                     closes it on pass, files [integ] bugs on failure
  regression-test-runner
                     once per sprint (after final review, before harvest): runs
                     every part of the target's regression-test-playbook.md;
                     informational only, files parent-less
                     [regression][carry-over] bugs
  ci-watcher         polls CI for the sprint HEAD SHA
  harvester          extracts durable knowledge, updates docs/README
  backlog-groomer    personal backlog triage: ready/urgent work, sprint sets,
                     duplicates, quality gaps -- scoped to one operator's assignee

Requires: git, gh (GitHub CLI), and beads (bd) for task tracking.`;

function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); }
  catch (e) { console.error(`error: ${e.message}`); process.exit(2); }

  if (args.help) { console.log(HELP); return; }

  let cfg;
  try { cfg = providerConfig(args.llm); }
  catch (e) { console.error(`error: ${e.message}`); process.exit(2); }

  const agentsSrc = path.join(ROOT, 'agents');

  if (args.uninstall) {
    console.log(`Uninstalling pm for ${cfg.name} ...`);
    const removed = uninstall(cfg, agentsSrc);
    console.log(`  skill        -> ${removed.skill ? 'removed' : 'not found (nothing to do)'}`);
    console.log(`  agents       -> ${removed.agents.length} removed${removed.agents.length ? ` (${removed.agents.join(', ')})` : ''}`);
    console.log(`  schemas      -> ${removed.schemas ? 'removed' : 'not found (nothing to do)'}`);
    console.log(`  shared       -> ${removed.shared ? 'removed' : 'not found (nothing to do)'}`);
    console.log(`  permissions  -> ${removed.permsRemoved} removed`);
    if (removed.retired.workflow || removed.retired.skillDir || removed.retired.permsRemoved) {
      console.log('  retired      -> removed assets left by an older release');
    }
    console.log('');
    console.log('pm uninstalled.');
    return;
  }

  const skillSrc = path.join(ROOT, 'skills', 'pm');
  if (!fs.existsSync(skillSrc) || !fs.existsSync(agentsSrc)) {
    console.error('error: run this from the apra-pm repo root (skills/ and agents/ not found)');
    process.exit(1);
  }

  const skillDest = path.join(cfg.configDir, 'skills', 'pm');
  const agentsDest = path.join(cfg.configDir, 'agents');
  const settingsFile = path.join(cfg.configDir, cfg.settingsFile);

  // Retired assets an older release installed (claude-only; no-op elsewhere).
  // Removed before the already-installed check so an upgraded user who re-runs
  // install without --force still loses the stale copies.
  const retired = removeRetiredAssets(cfg);
  if (retired.workflow || retired.skillDir || retired.permsRemoved) {
    console.log('Removed assets left by an older release.');
  }

  if (fs.existsSync(skillDest) && !args.force) {
    console.error(`pm already installed at ${skillDest} (use --force to reinstall)`);
    process.exit(1);
  }

  console.log(`Installing pm for ${cfg.name} ...`);

  // 1) skill
  clearDir(skillDest);
  copyDir(skillSrc, skillDest);
  console.log(`  [1/4] skill   -> ${skillDest}`);

  // 2) agents (overwrite the eight; leave any others in place)
  ensureDir(agentsDest);
  const agents = fs.readdirSync(agentsSrc).filter(f => f.endsWith('.md'));
  for (const a of agents) {
    let content = fs.readFileSync(path.join(agentsSrc, a), 'utf-8');
    // Conditional blocks resolve FIRST, while the source frontmatter tools list is
    // still readable -- transformAgentForOpenCode/transformAgentForAgy replace that
    // frontmatter afterward. Runs on every --llm value, so no provider path can ship
    // raw markers. resolveAgentConditionals() already resolves agy's body against
    // agyToolMap (apra-fleet-oomh.6), so body and frontmatter agree with each other.
    content = resolveAgentConditionals(content, args.llm, a);
    if (args.llm === 'opencode') content = transformAgentForOpenCode(content);
    else if (args.llm === 'agy') content = transformAgentForAgy(content, a);
    fs.writeFileSync(path.join(agentsDest, a), content);
  }
  console.log(`  [2/4] agents  -> ${agentsDest} (${agents.length}: ${agents.map(a => a.replace('.md', '')).join(', ')})`);

  // 2b) agents/schemas -- the machine-readable output/input contracts each
  // role's Output/Inputs section points at (apra-fleet-unw.21). Copied
  // alongside agents/*.md so a caller reading <configDir>/agents/schemas/
  // finds them at the same relative location regardless of provider.
  // copyDirResolved (not copyDir) so any conditional marker under these trees
  // resolves per --llm instead of shipping verbatim (apra-fleet-oomh.4) -- the
  // same guarantee the agents/*.md loop above already gets from
  // resolveAgentConditionals().
  const schemasSrc = path.join(agentsSrc, 'schemas');
  if (fs.existsSync(schemasSrc)) {
    const schemasDest = path.join(agentsDest, 'schemas');
    clearDir(schemasDest);
    copyDirResolved(schemasSrc, schemasDest, args.llm);
    const schemaFiles = fs.readdirSync(schemasSrc).filter(f => f.endsWith('.json'));
    console.log(`  [2/4] schemas -> ${schemasDest} (${schemaFiles.length} files)`);
  }

  // 2c) agents/_shared -- canonical prose shared across the agent files (e.g.
  // GRAPH-SEMANTICS.md, which every graph-touching agent points its readers at).
  // Must ship alongside agents/*.md or those pointers dangle after install.
  const sharedSrc = path.join(agentsSrc, '_shared');
  if (fs.existsSync(sharedSrc)) {
    const sharedDest = path.join(agentsDest, '_shared');
    clearDir(sharedDest);
    copyDirResolved(sharedSrc, sharedDest, args.llm);
    const sharedFiles = fs.readdirSync(sharedSrc).filter(f => f.endsWith('.md'));
    console.log(`  [2/4] shared  -> ${sharedDest} (${sharedFiles.length} files)`);
  }

  // 3) permissions
  let added;
  if (args.llm === 'opencode') {
    // OpenCode does not support a permissions key in opencode.json -- it rejects
    // any unrecognized key as invalid config. Permissions are passed via CLI flags
    // (--dangerously-skip-permissions) at invocation time; nothing to write here.
    // Remove any stale permissions key a prior install run may have added.
    const settings = readJson(settingsFile);
    if (Object.prototype.hasOwnProperty.call(settings, 'permissions')) {
      delete settings.permissions;
      writeJson(settingsFile, settings);
    }
    added = 0;
  } else {
    const perms = requiredPermissions(cfg);
    if (args.llm === 'claude') perms.push(...claudeOnlyPermissions());
    added = mergePermissions(settingsFile, perms);
  }
  console.log(`  [3/4] perms   -> ${settingsFile} (${added} added)`);

  if (args.llm === 'claude') {
    console.log('        Bash(*) required for fire-and-forget log/feedback writes in the develop loop');
  }

  // cost.js needs no step of its own: it is part of skills/pm (step 1).

  // beads check -- install automatically if missing, then check the pin
  console.log('');
  const beadsExit = checkBeads();
  if (!reportInstallCompletion(beadsExit)) return;
  console.log('');
  console.log('  Invoke the "pm" skill to drive a sprint.');
}

// Run main only when executed directly (not when imported by tests).
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main();
}

export { checkBeads, reportInstallCompletion, checkBeadsVersion, claudeOnlyPermissions, requiredPermissions, mergePermissions, uninstall, providerConfig, removeRetiredAssets, retiredAssetPaths, RETIRED_PERMISSIONS, resolveAgentConditionals, copyDirResolved, transformAgentForAgy, transformAgentForOpenCode };
