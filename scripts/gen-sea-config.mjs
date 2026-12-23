#!/usr/bin/env node
/**
 * gen-sea-config.mjs — Generate SEA config with asset manifest
 *
 * Scans hooks/, scripts/, packages/apra-fleet-se/apra-pm/skills/pm/ and builds:
 * 1. dist/sea-manifest.json — asset index for install.ts
 * 2. dist/sea-config.json   — Node.js SEA configuration
 */

import { readFileSync, writeFileSync, readdirSync, statSync, lstatSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const distDir = join(root, 'dist');

mkdirSync(distDir, { recursive: true });

// Collect files recursively
function collectFiles(dir, base, rootBase) {
  const effectiveRootBase = rootBase ?? base;
  const results = {};
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    const relPath = join(base, entry.name).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      Object.assign(results, collectFiles(fullPath, relPath, effectiveRootBase));
    } else {
      results[relative(effectiveRootBase, relPath).replace(/\\/g, '/')] = relPath;
    }
  }
  return results;
}

// Directory names excluded (recursively) when collecting package trees for the
// workflow-runtime / built-in-workflow asset sections (test fixtures, docs,
// build scripts, and standalone examples are never needed at runtime).
const PACKAGE_TREE_EXCLUDE_DIRS = new Set(['test', 'docs', 'scripts', 'examples']);

// Same as collectFiles, but skips any directory whose name is in excludeDirs
// (checked at every depth, not just the top level). `base` here is always the
// REAL path relative to root (so the returned values remain valid `join(root,
// value)` disk paths) -- unlike collectFiles's other call sites, `base` is
// never a synthetic manifest namespace.
function collectFilesFiltered(dir, base, rootBase, excludeDirs = PACKAGE_TREE_EXCLUDE_DIRS) {
  const effectiveRootBase = rootBase ?? base;
  const results = {};
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && excludeDirs.has(entry.name)) continue;
    const fullPath = join(dir, entry.name);
    const relPath = join(base, entry.name).replace(/\\/g, '/');
    if (entry.isDirectory()) {
      Object.assign(results, collectFilesFiltered(fullPath, relPath, effectiveRootBase, excludeDirs));
    } else {
      results[relative(effectiveRootBase, relPath).replace(/\\/g, '/')] = relPath;
    }
  }
  return results;
}

// Collects a package/module tree using its REAL root-relative path (so values
// stay valid disk paths for `join(root, value)`), then re-keys the result
// under `manifestPrefix` so multiple trees can be merged into one manifest
// section (e.g. workflowRuntime) without key collisions between packages that
// each have their own package.json / src / etc.
function collectPackageTree(sourceDir, manifestPrefix, excludeDirs = PACKAGE_TREE_EXCLUDE_DIRS) {
  const rootRelBase = relative(root, sourceDir).replace(/\\/g, '/');
  const raw = collectFilesFiltered(sourceDir, rootRelBase, rootRelBase, excludeDirs);
  const results = {};
  for (const [shortKey, diskPath] of Object.entries(raw)) {
    results[`${manifestPrefix}/${shortKey}`] = diskPath;
  }
  return results;
}

// Build manifest — use collectFiles for all three (handles subdirectories)
const hooks = collectFiles(join(root, 'hooks'), 'hooks');

const allScripts = collectFiles(join(root, 'scripts'), 'scripts');
// Filter out build scripts — only include runtime scripts
const scripts = {};
for (const [name, assetPath] of Object.entries(allScripts)) {
  if (!name.endsWith('.mjs')) scripts[name] = assetPath;
}

const skills = collectFiles(join(root, 'packages', 'apra-fleet-se', 'apra-pm', 'skills', 'pm'), 'packages/apra-fleet-se/apra-pm/skills/pm', 'packages/apra-fleet-se/apra-pm/skills/pm');
const fleetSkills = collectFiles(join(root, 'skills', 'fleet'), 'skills/fleet');
// Sourced straight from apra-pm, same as agentSchemas below -- no dist/agents
// copy step required. (Used to read from dist/agents so scripts/dist-pm.mjs could
// inline a `<!-- GRAPH-SEMANTICS -->` marker into each agent file first; apra-pm
// PR#29 replaced that marker with an explicit prose pointer to
// apra-pm/agents/_shared/GRAPH-SEMANTICS.md in every agent file, so there is
// nothing left for dist-pm.mjs to resolve here.)
const agentsDir = join(root, 'packages', 'apra-fleet-se', 'apra-pm', 'agents');
const agents = collectFiles(agentsDir, 'packages/apra-fleet-se/apra-pm/agents', 'packages/apra-fleet-se/apra-pm/agents');
// fleet-sprint-cli helper skill -- ships inside the fleet-sprint package and is
// installed for EVERY LLM provider (not provider-specific).
const fleetSprintCliSkill = collectFiles(
  join(root, 'packages', 'apra-fleet-se', 'fleet-sprint', 'skills', 'fleet-sprint-cli'),
  'packages/apra-fleet-se/fleet-sprint/skills/fleet-sprint-cli',
  'packages/apra-fleet-se/fleet-sprint/skills/fleet-sprint-cli'
);
// fleet-supervisor helper skill -- how to drive fleet-sprints via the
// supervisor HTTP API (start/check/kill), as opposed to fleet-sprint-cli
// above (the direct CLI invocation). Ships alongside it, same rationale.
const fleetSupervisorSkill = collectFiles(
  join(root, 'packages', 'apra-fleet-se', 'fleet-sprint', 'skills', 'fleet-supervisor'),
  'packages/apra-fleet-se/fleet-sprint/skills/fleet-supervisor',
  'packages/apra-fleet-se/fleet-sprint/skills/fleet-supervisor'
);

// fleet-gateway-setup skill -- drives an agent through the fleet-gateway Azure
// deploy kit. Ships with the gateway package, same provider-agnostic rationale.
const fleetGatewaySetupSkill = collectFiles(
  join(root, 'packages', 'apra-fleet-gateway', 'skills', 'fleet-gateway-setup'),
  'packages/apra-fleet-gateway/skills/fleet-gateway-setup',
  'packages/apra-fleet-gateway/skills/fleet-gateway-setup'
);
if (!fleetGatewaySetupSkill['SKILL.md']) {
  console.error('Error: packages/apra-fleet-gateway/skills/fleet-gateway-setup/SKILL.md is missing.');
  process.exit(1);
}

// fleet-gateway package, installed to ~/.apra-fleet/gateway. SECURITY: shipped from an explicit
// ALLOWLIST, never as a whole tree -- a checkout that ran the deploy kit can hold a live private
// signing key and deployment files (keys/, config.env, .state.env, gateway.json). GATEWAY_SHIP_ALLOWLIST,
// isGatewaySecretPath and collectGatewayShipFiles mirror src/cli/install.ts EXACTLY (dev-mode
// buildDevManifest uses those; parity is tested) -- keep them in lockstep.
const GATEWAY_PACKAGE_BASE = 'packages/apra-fleet-gateway';
const GATEWAY_SHIP_ALLOWLIST = [
  'package.json',
  'README.md',
  'bin/',
  'src/',
  'web/',
  'deploy/azure/*.sh',
  'deploy/azure/*.mjs',
  'deploy/azure/infra/',
  'deploy/azure/config.example.env',
  'deploy/azure/README.md',
  'examples/*.json',
  'docs/setup-azure.md',
  'docs/identity-providers.md',
  'docs/transports.md',
  'docs/security.md',
];
function isGatewaySecretPath(relPath) {
  const parts = relPath.replace(/\\/g, '/').split('/');
  const base = parts[parts.length - 1];
  if (parts.slice(0, -1).some((d) => d === 'keys' || d === 'node_modules' || d.startsWith('.'))) return true;
  if (base.startsWith('.')) return true;
  if (/\.(pem|key|pfx|p12|crt|cer)$/i.test(base)) return true;
  return base === 'config.env' || base === 'gateway.json' || base === 'supervisor.env';
}
function collectGatewayShipFiles() {
  const pkgDir = join(root, ...GATEWAY_PACKAGE_BASE.split('/'));
  const found = [];
  if (!existsSync(join(pkgDir, 'package.json'))) return {};
  const walk = (rel) => {
    const dir = join(pkgDir, ...rel.split('/'));
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const childRel = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(childRel);
      else if (e.isFile()) found.push(childRel);
    }
  };
  for (const entry of GATEWAY_SHIP_ALLOWLIST) {
    if (entry.endsWith('/')) {
      walk(entry.slice(0, -1));
    } else if (entry.includes('*')) {
      const slash = entry.lastIndexOf('/');
      const rel = entry.slice(0, slash);
      const ext = entry.slice(slash + 2);
      const dir = join(pkgDir, ...rel.split('/'));
      if (!existsSync(dir)) continue;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isFile() && e.name.endsWith(ext)) found.push(`${rel}/${e.name}`);
      }
    } else {
      const p = join(pkgDir, ...entry.split('/'));
      if (existsSync(p) && lstatSync(p).isFile()) found.push(entry);
    }
  }
  const out = {};
  for (const rel of [...new Set(found)].sort()) {
    if (!isGatewaySecretPath(rel)) out[rel] = `${GATEWAY_PACKAGE_BASE}/${rel}`;
  }
  return out;
}
const gatewayPackage = collectGatewayShipFiles();
if (!gatewayPackage['bin/fleet-gateway.mjs']) {
  console.error('Error: packages/apra-fleet-gateway/bin/fleet-gateway.mjs is missing (fleet-gateway package).');
  process.exit(1);
}

// fleet-status Claude Code mod (plugins/claude-code/fleet-status): runtime
// files only, keyed '<plugin>/<path in plugin>'. claudeModRuntimeFile mirrors
// isClaudeModRuntimeFile in src/cli/claude-mod.ts EXACTLY (dev-mode
// buildDevManifest uses that one) -- keep the two in lockstep.
const CLAUDE_MOD_EXCLUDED_DIRS = new Set(['tests', 'test', 'node_modules']);
function claudeModRuntimeFile(relPath) {
  const p = relPath.replace(/\\/g, '/');
  if (p === 'tsconfig.json') return false;
  if (p.startsWith('.claude-plugin/types/')) return false;
  const parts = p.split('/');
  if (parts.slice(0, -1).some((d) => CLAUDE_MOD_EXCLUDED_DIRS.has(d))) return false;
  if (parts[parts.length - 1] === '.gitignore') return false;
  return true;
}
const claudePlugins = {};
for (const [rel, diskPath] of Object.entries(collectFiles(
  join(root, 'plugins', 'claude-code', 'fleet-status'),
  'plugins/claude-code/fleet-status',
  'plugins/claude-code/fleet-status'
))) {
  if (claudeModRuntimeFile(rel)) claudePlugins[`fleet-status/${rel}`] = diskPath;
}
if (!claudePlugins['fleet-status/.claude-plugin/plugin.json']) {
  console.error('Error: plugins/claude-code/fleet-status/.claude-plugin/plugin.json is missing (fleet-status Claude Code mod).');
  process.exit(1);
}

if (Object.keys(skills).length === 0) {
  console.error('Error: apra-pm directory is missing (skills/pm is empty).');
  process.exit(1);
}
if (Object.keys(agents).length === 0) {
  console.error('Error: apra-pm directory is missing (agents is empty).');
  process.exit(1);
}

// Workflow runtime: the two @apralabs packages (workflow engine + client) plus
// the ajv validator subtree and its 4 runtime deps. Shipped as verbatim files
// (never bundled into sea-bundle.cjs) so the on-disk workflow packages can
// `import()` them at runtime with zero source changes. Hard-fail if the ajv
// dependency tree is missing -- mirrors the apra-pm package guard above.
const ajvDir = join(root, 'node_modules', 'ajv');
if (!existsSync(ajvDir)) {
  console.error('Error: node_modules/ajv is missing (required for the workflow-runtime SEA assets).');
  console.error('Run: npm install');
  process.exit(1);
}

const workflowRuntime = {
  ...collectPackageTree(join(root, 'packages', 'apra-fleet-workflow'), '@apralabs/apra-fleet-workflow'),
  ...collectPackageTree(join(root, 'packages', 'apra-fleet-client'), '@apralabs/apra-fleet-client'),
  ...collectPackageTree(ajvDir, 'ajv'),
  ...collectPackageTree(join(root, 'node_modules', 'fast-deep-equal'), 'fast-deep-equal'),
  ...collectPackageTree(join(root, 'node_modules', 'fast-uri'), 'fast-uri'),
  ...collectPackageTree(join(root, 'node_modules', 'json-schema-traverse'), 'json-schema-traverse'),
  ...collectPackageTree(join(root, 'node_modules', 'require-from-string'), 'require-from-string'),
  // undici: direct runtime dep of @apralabs/apra-fleet-client (transport.mjs
  // imports it). Absent from this list, every CI-built binary died at first
  // workflow import inside the extracted runtime with ERR_MODULE_NOT_FOUND
  // (all 3 platforms, run 29867644753) -- local builds masked it because the
  // workspace node_modules was still resolvable next to dist/. undici has no
  // runtime dependencies of its own, so the single tree suffices.
  ...collectPackageTree(join(root, 'node_modules', 'undici'), 'undici'),
  // ws: the fleet-gateway's only runtime dependency (no dependencies of its own). The installed
  // gateway (~/.apra-fleet/gateway) resolves it from ~/.apra-fleet/node_modules.
  ...collectPackageTree(join(root, 'node_modules', 'ws'), 'ws'),
};
if (!existsSync(join(root, 'node_modules', 'ws', 'package.json'))) {
  console.error('Error: node_modules/ws is missing (required by the fleet-gateway runtime). Run: npm install');
  process.exit(1);
}
// Same drift guard for the gateway: every dependency it declares must ship in the runtime tree.
const gatewayPkg = JSON.parse(readFileSync(join(root, 'packages', 'apra-fleet-gateway', 'package.json'), 'utf-8'));
for (const dep of Object.keys(gatewayPkg.dependencies ?? {})) {
  if (!Object.keys(workflowRuntime).some((assetName) => assetName.startsWith(`${dep}/`))) {
    console.error(`Error: @apralabs/apra-fleet-gateway depends on '${dep}' but gen-sea-config.mjs does not ship it in the workflow runtime tree.`);
    process.exit(1);
  }
}

// Guard against this list silently drifting from apra-fleet-client's real
// dependency set again: every dependency the client package declares must be
// shipped in the runtime tree above (or be one of the @apralabs packages).
const clientPkg = JSON.parse(readFileSync(join(root, 'packages', 'apra-fleet-client', 'package.json'), 'utf-8'));
for (const dep of Object.keys(clientPkg.dependencies ?? {})) {
  if (dep.startsWith('@apralabs/')) continue;
  // collectPackageTree keys assets as '<manifestPrefix>/<pathInPackage>', so a
  // shipped dependency appears as 'undici/package.json', 'ajv/dist/...', etc.
  const shipped = Object.keys(workflowRuntime).some((assetName) => assetName === dep || assetName.startsWith(`${dep}/`));
  if (!shipped) {
    console.error(`Error: @apralabs/apra-fleet-client depends on '${dep}' but gen-sea-config.mjs does not ship it in the workflow runtime tree.`);
    console.error('Add a collectPackageTree(...) entry for it above.');
    process.exit(1);
  }
}

// Agent role schemas: the glob over apra-pm/agents/schemas is
// authoritative for the file count -- do not hardcode it. Hard-fail if the
// directory is missing (same guard pattern as the skills/agents
// check above).
const agentSchemasDir = join(root, 'packages', 'apra-fleet-se', 'apra-pm', 'agents', 'schemas');
if (!existsSync(agentSchemasDir)) {
  console.error('Error: packages/apra-fleet-se/apra-pm/agents/schemas is missing.');
  process.exit(1);
}
const agentSchemas = collectPackageTree(agentSchemasDir, 'agentSchemas');

// Built-in workflows: verbatim copy of the fleet-sprint package tree (minus
// test/docs/scripts) plus the hello-world example and the
// pr-reviewer workflow, both authored in-repo.
// docs/ is excluded from the package tree, except the one doc the runtime
// points operators at (the beads size warning names its installed path).
// Keep in step with src/cli/install.ts FLEET_SPRINT_SHIPPED_DOCS.
const FLEET_SPRINT_SHIPPED_DOCS = ['docs/beads-maintenance-playbook.md'];
for (const rel of FLEET_SPRINT_SHIPPED_DOCS) {
  if (!existsSync(join(root, 'packages', 'apra-fleet-se', rel))) {
    console.error(`Error: packages/apra-fleet-se/${rel} is missing.`);
    process.exit(1);
  }
}
const builtinWorkflows = {
  // pr-reviewer lives in the same package but is a workflow of its own.
  ...collectPackageTree(join(root, 'packages', 'apra-fleet-se'), 'fleet-sprint', new Set([...PACKAGE_TREE_EXCLUDE_DIRS, 'pr-reviewer'])),
  ...Object.fromEntries(FLEET_SPRINT_SHIPPED_DOCS.map((rel) => [`fleet-sprint/${rel}`, `packages/apra-fleet-se/${rel}`])),
  ...collectPackageTree(join(root, 'examples', 'workflows', 'hello-world'), 'hello-world'),
  ...collectPackageTree(join(root, 'packages', 'apra-fleet-se', 'pr-reviewer'), 'pr-reviewer'),
};

const versionFile = JSON.parse(readFileSync(join(root, 'version.json'), 'utf-8'));

const manifest = {
  version: versionFile.version,
  hooks,
  scripts,
  skills,
  fleetSkills,
  agents,
  workflowRuntime,
  agentSchemas,
  builtinWorkflows,
  fleetSprintCliSkill,
  fleetSupervisorSkill,
  claudePlugins,
  gatewayPackage,
  fleetGatewaySetupSkill,
};

writeFileSync(join(distDir, 'sea-manifest.json'), JSON.stringify(manifest, null, 2));
console.log('Generated dist/sea-manifest.json');
console.log(`  Hooks:        ${Object.keys(hooks).length} files`);
console.log(`  Scripts:      ${Object.keys(scripts).length} files`);
console.log(`  Skills (pm):  ${Object.keys(skills).length} files`);
console.log(`  Skills (fleet): ${Object.keys(fleetSkills).length} files`);
console.log(`  Agents:       ${Object.keys(agents).length} files`);
console.log(`  Workflow runtime:   ${Object.keys(workflowRuntime).length} files`);
console.log(`  Agent schemas:      ${Object.keys(agentSchemas).length} files`);
console.log(`  Built-in workflows: ${Object.keys(builtinWorkflows).length} files`);
console.log(`  Skill (fleet-sprint-cli): ${Object.keys(fleetSprintCliSkill).length} files`);
console.log(`  Skill (fleet-supervisor): ${Object.keys(fleetSupervisorSkill).length} files`);
console.log(`  Claude plugins (fleet-status mod): ${Object.keys(claudePlugins).length} files`);
console.log(`  fleet-gateway package: ${Object.keys(gatewayPackage).length} files`);
console.log(`  Skill (fleet-gateway-setup): ${Object.keys(fleetGatewaySetupSkill).length} files`);

// Build SEA config with assets
const assets = {};

// Add manifest itself
assets['manifest.json'] = join(distDir, 'sea-manifest.json');

// Add all hook files
for (const [, relPath] of Object.entries(hooks)) {
  assets[relPath] = join(root, relPath);
}

// Add all script files
for (const [, relPath] of Object.entries(scripts)) {
  assets[relPath] = join(root, relPath);
}

// Add all skill files
for (const [, relPath] of Object.entries(skills)) {
  assets[relPath] = join(root, relPath);
}

// Add all fleet skill files
for (const [, relPath] of Object.entries(fleetSkills)) {
  assets[relPath] = join(root, relPath);
}

// Add all agent files
for (const [, relPath] of Object.entries(agents)) {
  assets[relPath] = join(root, relPath);
}

// Add workflow-runtime, agent-schema, and built-in-workflow files
for (const [, relPath] of Object.entries(workflowRuntime)) {
  assets[relPath] = join(root, relPath);
}
for (const [, relPath] of Object.entries(agentSchemas)) {
  assets[relPath] = join(root, relPath);
}
for (const [, relPath] of Object.entries(builtinWorkflows)) {
  assets[relPath] = join(root, relPath);
}
// Add fleet-sprint-cli skill files
for (const [, relPath] of Object.entries(fleetSprintCliSkill)) {
  assets[relPath] = join(root, relPath);
}
// Add fleet-supervisor skill files
for (const [, relPath] of Object.entries(fleetSupervisorSkill)) {
  assets[relPath] = join(root, relPath);
}
// Add fleet-status Claude Code mod files
for (const [, relPath] of Object.entries(claudePlugins)) {
  assets[relPath] = join(root, relPath);
}

// Add fleet-gateway package and setup skill files
for (const [, relPath] of Object.entries(gatewayPackage)) {
  assets[relPath] = join(root, relPath);
}
for (const [, relPath] of Object.entries(fleetGatewaySetupSkill)) {
  assets[relPath] = join(root, relPath);
}

// onnxruntime-web WASM binary for the KB embedder. The asset name must equal
// WASM_SEA_ASSET in src/services/knowledge/embedding/embedder.ts. Embedded
// (rather than fetched at runtime) so the binary works offline and stays
// version-locked to the Emscripten glue esbuild bundled from the same
// package; the embedding MODEL is never shipped (it downloads on first use).
const ortWasm = join(root, 'node_modules', 'onnxruntime-web', 'dist', 'ort-wasm-simd-threaded.wasm');
if (!existsSync(ortWasm)) {
  console.error('Error: node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm is missing (KB embedder runtime).');
  console.error('Run: npm install');
  process.exit(1);
}
assets['onnxruntime-web/ort-wasm-simd-threaded.wasm'] = ortWasm;

// KB embed worker script (built by build-sea.mjs). The asset name must equal
// EMBED_WORKER_SEA_ASSET in src/services/knowledge/embedding/worker-runtime.ts:
// in the binary the worker is started from this asset's source (eval), since
// a SEA has no script file on disk.
const embedWorker = join(distDir, 'kb-embed-worker.cjs');
if (!existsSync(embedWorker)) {
  console.error('Error: dist/kb-embed-worker.cjs is missing (KB embed worker). Run: npm run build:sea');
  process.exit(1);
}
assets['kb/embed-worker.cjs'] = embedWorker;

const seaConfig = {
  main: join(distDir, 'sea-bundle.cjs'),
  output: join(distDir, 'sea-prep.blob'),
  disableExperimentalSEAWarning: true,
  useCodeCache: true,
  assets,
};

writeFileSync(join(distDir, 'sea-config.json'), JSON.stringify(seaConfig, null, 2));
console.log('Generated dist/sea-config.json');
console.log(`  Total assets: ${Object.keys(assets).length}`);

// Blob-size delta line: total bytes of all asset files (excluding the main
// script itself), for CI to eyeball binary-size growth across builds.
let totalAssetBytes = 0;
for (const assetPath of Object.values(assets)) {
  try {
    totalAssetBytes += statSync(assetPath).size;
  } catch {
    // Asset path missing on disk (e.g. an inline-generated manifest entry) --
    // skip rather than fail the byte total.
  }
}
console.log(`  Total asset bytes: ${totalAssetBytes} (${(totalAssetBytes / (1024 * 1024)).toFixed(2)} MB)`);
