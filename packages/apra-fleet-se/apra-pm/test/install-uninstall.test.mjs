import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import {
  uninstall, requiredPermissions, claudeOnlyPermissions,
  removeRetiredAssets, retiredAssetPaths, RETIRED_PERMISSIONS,
} from '../install.mjs';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dir, '..');
const agentsSrc = path.join(REPO_ROOT, 'agents');

// Builds a synthetic <configDir> that looks like what install() would have
// produced, plus some content of the user's own that must survive uninstall.
// Using a plain { name, configDir, settingsFile } cfg object (rather than
// providerConfig()) keeps this test independent of the real home directory.
function seedInstalledConfigDir(cfg, { withCustomExtras = true, withRetired = true } = {}) {
  fs.mkdirSync(path.join(cfg.configDir, 'skills', 'pm'), { recursive: true });
  fs.writeFileSync(path.join(cfg.configDir, 'skills', 'pm', 'SKILL.md'), 'skill body');
  fs.writeFileSync(path.join(cfg.configDir, 'skills', 'pm', 'cost.js'), '// cost fns');

  fs.mkdirSync(path.join(cfg.configDir, 'agents'), { recursive: true });
  for (const f of fs.readdirSync(agentsSrc).filter((f) => f.endsWith('.md'))) {
    fs.copyFileSync(path.join(agentsSrc, f), path.join(cfg.configDir, 'agents', f));
  }

  const schemasSrc = path.join(agentsSrc, 'schemas');
  if (fs.existsSync(schemasSrc)) {
    fs.mkdirSync(path.join(cfg.configDir, 'agents', 'schemas'), { recursive: true });
    for (const f of fs.readdirSync(schemasSrc).filter((f) => f.endsWith('.json'))) {
      fs.copyFileSync(path.join(schemasSrc, f), path.join(cfg.configDir, 'agents', 'schemas', f));
    }
  }

  const perms = [...requiredPermissions(cfg)];
  if (cfg.name === 'Claude') perms.push(...claudeOnlyPermissions());
  if (withRetired) perms.push(...RETIRED_PERMISSIONS);
  if (withCustomExtras) {
    fs.writeFileSync(path.join(cfg.configDir, 'agents', 'my-custom-agent.md'), 'a user agent, not ours');
    perms.push('Bash(npm:*)'); // a permission the user configured themselves
  }
  fs.writeFileSync(path.join(cfg.configDir, cfg.settingsFile), JSON.stringify({ permissions: { allow: perms } }, null, 2));

  // Assets an older release installed for every provider dir it was run against
  // (claude-only in practice); seeded everywhere so the non-claude no-op is proven.
  if (withRetired) seedRetired(cfg);
  if (withCustomExtras) {
    fs.mkdirSync(path.join(cfg.configDir, 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(cfg.configDir, 'workflows', 'my-other-workflow.js'), 'keep me');
  }

  return perms;
}

function seedRetired(cfg) {
  const p = retiredAssetPaths(cfg);
  fs.mkdirSync(path.dirname(p.workflow), { recursive: true });
  fs.writeFileSync(p.workflow, '// stale');
  fs.mkdirSync(p.skillDir, { recursive: true });
  fs.writeFileSync(path.join(p.skillDir, 'SKILL.md'), 'stale');
}

function makeTmpCfg(name = 'Claude') {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-uninstall-test-'));
  return { name, configDir, settingsFile: 'settings.json' };
}

test('uninstall() removes the whole skills/pm directory', () => {
  const cfg = makeTmpCfg();
  seedInstalledConfigDir(cfg);
  const removed = uninstall(cfg, agentsSrc);
  assert.equal(removed.skill, true);
  assert.equal(fs.existsSync(path.join(cfg.configDir, 'skills', 'pm')), false);
  fs.rmSync(cfg.configDir, { recursive: true, force: true });
});

test('uninstall() removes only the agent files it installed, leaving the user\'s own agent', () => {
  const cfg = makeTmpCfg();
  seedInstalledConfigDir(cfg);
  const removed = uninstall(cfg, agentsSrc);
  const expected = fs.readdirSync(agentsSrc).filter((f) => f.endsWith('.md'));
  assert.deepEqual([...removed.agents].sort(), [...expected].sort());
  assert.equal(fs.existsSync(path.join(cfg.configDir, 'agents', 'my-custom-agent.md')), true, 'user agent must survive');
  for (const f of expected) {
    assert.equal(fs.existsSync(path.join(cfg.configDir, 'agents', f)), false, `${f} should be removed`);
  }
  fs.rmSync(cfg.configDir, { recursive: true, force: true });
});

test('uninstall() removes agents/schemas (apra-fleet-unw.21)', () => {
  const cfg = makeTmpCfg();
  seedInstalledConfigDir(cfg);
  assert.equal(fs.existsSync(path.join(cfg.configDir, 'agents', 'schemas')), true, 'test setup: schemas should have been seeded');
  const removed = uninstall(cfg, agentsSrc);
  assert.equal(removed.schemas, true);
  assert.equal(fs.existsSync(path.join(cfg.configDir, 'agents', 'schemas')), false);
  fs.rmSync(cfg.configDir, { recursive: true, force: true });
});

test('uninstall() removes only the permissions it added, leaving user-added permissions', () => {
  const cfg = makeTmpCfg();
  const perms = seedInstalledConfigDir(cfg);
  uninstall(cfg, agentsSrc);
  const settings = JSON.parse(fs.readFileSync(path.join(cfg.configDir, 'settings.json'), 'utf-8'));
  assert.ok(settings.permissions.allow.includes('Bash(npm:*)'), 'user permission must survive');
  const installedPerms = new Set([...requiredPermissions(cfg), ...claudeOnlyPermissions()]);
  for (const p of settings.permissions.allow) {
    assert.equal(installedPerms.has(p), false, `installed permission "${p}" should have been removed`);
  }
  fs.rmSync(cfg.configDir, { recursive: true, force: true });
});

test('uninstall() removes the retired workflow, skill and permissions for Claude, leaving other workflow files', () => {
  const cfg = makeTmpCfg('Claude');
  seedInstalledConfigDir(cfg);
  const removed = uninstall(cfg, agentsSrc);
  const p = retiredAssetPaths(cfg);
  assert.deepEqual(removed.retired, { workflow: true, skillDir: true, permsRemoved: RETIRED_PERMISSIONS.length });
  assert.equal(fs.existsSync(p.workflow), false);
  assert.equal(fs.existsSync(p.skillDir), false);
  assert.equal(fs.existsSync(path.join(cfg.configDir, 'workflows', 'my-other-workflow.js')), true);
  const settings = JSON.parse(fs.readFileSync(path.join(cfg.configDir, 'settings.json'), 'utf-8'));
  for (const r of RETIRED_PERMISSIONS) assert.equal(settings.permissions.allow.includes(r), false, r);
  fs.rmSync(cfg.configDir, { recursive: true, force: true });
});

test('uninstall() does not touch the retired paths for non-claude providers', () => {
  const cfg = makeTmpCfg('OpenCode');
  seedInstalledConfigDir(cfg);
  const removed = uninstall(cfg, agentsSrc);
  assert.deepEqual(removed.retired, { workflow: false, skillDir: false, permsRemoved: 0 });
  assert.equal(fs.existsSync(retiredAssetPaths(cfg).workflow), true);
  fs.rmSync(cfg.configDir, { recursive: true, force: true });
});

// Upgrade path: an upgraded user re-runs install, not uninstall. install()
// calls removeRetiredAssets(); this proves the function clears a config dir an
// older release left behind while keeping the current install and the user's own
// entries intact.
test('removeRetiredAssets() clears an upgraded Claude config dir and keeps everything else', () => {
  const cfg = makeTmpCfg('Claude');
  seedInstalledConfigDir(cfg);
  const removed = removeRetiredAssets(cfg);
  assert.deepEqual(removed, { workflow: true, skillDir: true, permsRemoved: RETIRED_PERMISSIONS.length });
  const p = retiredAssetPaths(cfg);
  assert.equal(fs.existsSync(p.workflow), false);
  assert.equal(fs.existsSync(p.skillDir), false);
  assert.equal(fs.existsSync(path.join(cfg.configDir, 'skills', 'pm', 'SKILL.md')), true, 'current skill must survive');
  assert.equal(fs.existsSync(path.join(cfg.configDir, 'workflows', 'my-other-workflow.js')), true);
  const allow = JSON.parse(fs.readFileSync(path.join(cfg.configDir, 'settings.json'), 'utf-8')).permissions.allow;
  assert.ok(allow.includes('Bash(npm:*)'), 'user permission must survive');
  for (const q of [...requiredPermissions(cfg), ...claudeOnlyPermissions()]) assert.ok(allow.includes(q), q);
  for (const r of RETIRED_PERMISSIONS) assert.equal(allow.includes(r), false, r);
  // idempotent
  assert.deepEqual(removeRetiredAssets(cfg), { workflow: false, skillDir: false, permsRemoved: 0 });
  fs.rmSync(cfg.configDir, { recursive: true, force: true });
});

test('install.mjs re-run without --force still removes retired assets before refusing', () => {
  // A sandboxed home (HOME and USERPROFILE, so os.homedir() points inside it on
  // every OS) holding an existing pm install plus an older release's leftovers.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-reinstall-'));
  const cfg = { name: 'Claude', configDir: path.join(home, '.claude'), settingsFile: 'settings.json' };
  seedInstalledConfigDir(cfg);
  const r = spawnSync(process.execPath, [path.join(REPO_ROOT, 'install.mjs'), '--llm', 'claude'], {
    cwd: REPO_ROOT, encoding: 'utf-8', env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  assert.equal(r.status, 1, `expected the already-installed refusal, got ${r.status}: ${r.stderr}`);
  assert.match(r.stderr, /pm already installed/);
  const p = retiredAssetPaths(cfg);
  assert.equal(fs.existsSync(p.workflow), false);
  assert.equal(fs.existsSync(p.skillDir), false);
  const allow = JSON.parse(fs.readFileSync(path.join(cfg.configDir, 'settings.json'), 'utf-8')).permissions.allow;
  for (const q of RETIRED_PERMISSIONS) assert.equal(allow.includes(q), false, q);
  fs.rmSync(home, { recursive: true, force: true });
});

test('uninstall() is a safe no-op when nothing was ever installed', () => {
  const cfg = makeTmpCfg();
  fs.mkdirSync(cfg.configDir, { recursive: true });
  const removed = uninstall(cfg, agentsSrc);
  assert.deepEqual(removed, { skill: false, agents: [], schemas: false, shared: false, permsRemoved: 0, retired: { workflow: false, skillDir: false, permsRemoved: 0 } });
  fs.rmSync(cfg.configDir, { recursive: true, force: true });
});
