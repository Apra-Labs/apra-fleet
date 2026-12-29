/**
 * Integration test for scripts/gen-sea-config.mjs -- the standalone build
 * script that scans hooks/, scripts/, skills/, and packages/apra-fleet-se/apra-pm/ and writes
 * dist/sea-manifest.json (baked into the SEA binary at build time).
 *
 * Runs the real script against the real packages/apra-fleet-se/apra-pm package checkout
 * (no mocking -- this script has no exported functions to unit test, and its
 * only job is to describe what's actually on disk). Guards against
 * regressions like the GAP A bug: a nested-directory walker that silently
 * drops agents/schemas/ and agents/_shared/.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const manifestPath = path.join(root, 'dist', 'sea-manifest.json');
const configPath = path.join(root, 'dist', 'sea-config.json');

describe('gen-sea-config.mjs -- generated SEA manifest', () => {
  let manifest: {
    agents: Record<string, string>;
    skills: Record<string, string>;
  };

  beforeAll(() => {
    if (!existsSync(path.join(root, 'packages', 'apra-fleet-se', 'apra-pm', 'agents'))) {
      throw new Error('packages/apra-fleet-se/apra-pm package directory is missing -- re-clone the repo.');
    }
    // The generator refuses to run without the KB embed worker bundle, which
    // only build:sea produces; a plain `npm run build` tree does not have it.
    if (!existsSync(path.join(root, 'dist', 'kb-embed-worker.cjs'))) {
      execFileSync('node', ['scripts/build-sea.mjs'], { cwd: root, stdio: 'pipe' });
    }
    execFileSync('node', ['scripts/gen-sea-config.mjs'], { cwd: root, stdio: 'pipe' });
    manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
  }, 120_000);

  it('ships only the beads maintenance playbook from packages/apra-fleet-se/docs into the fleet-sprint workflow', () => {
    const bw = (manifest as unknown as { builtinWorkflows: Record<string, string> }).builtinWorkflows;
    expect(bw['fleet-sprint/docs/beads-maintenance-playbook.md']).toBe('packages/apra-fleet-se/docs/beads-maintenance-playbook.md');
    expect(Object.keys(bw).filter((k) => k.startsWith('fleet-sprint/docs/'))).toEqual(['fleet-sprint/docs/beads-maintenance-playbook.md']);
    const cfg = JSON.parse(readFileSync(configPath, 'utf-8'));
    expect(Object.values(cfg.assets ?? {}).some((p) => String(p).replace(/\\/g, '/').endsWith('packages/apra-fleet-se/docs/beads-maintenance-playbook.md'))).toBe(true);
  });

  it('includes agents/schemas/*.json role I/O contracts', () => {
    const schemaKeys = Object.keys(manifest.agents).filter(k => k.startsWith('schemas/') && k.endsWith('.json'));
    expect(schemaKeys.length).toBeGreaterThan(0);
    expect(schemaKeys).toContain('schemas/doer-output.json');
  });

  it('includes agents/_shared/GRAPH-SEMANTICS.md', () => {
    expect(Object.keys(manifest.agents)).toContain('_shared/GRAPH-SEMANTICS.md');
  });

  it('embeds the onnxruntime-web WASM binary under the asset name the KB embedder reads', async () => {
    const { WASM_SEA_ASSET } = await import('../src/services/knowledge/embedding/embedder.js');
    const config = JSON.parse(readFileSync(configPath, 'utf-8')) as { assets: Record<string, string> };
    const wasm = config.assets[WASM_SEA_ASSET];
    expect(wasm).toBe(path.join(root, 'node_modules', 'onnxruntime-web', 'dist', 'ort-wasm-simd-threaded.wasm'));
    expect(existsSync(wasm)).toBe(true);
  });

  it('embeds the KB embed worker bundle under the asset name the worker runtime reads', async () => {
    const { EMBED_WORKER_SEA_ASSET } = await import('../src/services/knowledge/embedding/embedder.js');
    const config = JSON.parse(readFileSync(configPath, 'utf-8')) as { assets: Record<string, string> };
    expect(config.assets[EMBED_WORKER_SEA_ASSET]).toBe(path.join(root, 'dist', 'kb-embed-worker.cjs'));
  });

  it('ships the pm cost.js with the pm skill files', () => {
    expect(Object.keys(manifest.skills)).toContain('cost.js');
  });

  it('still includes plain role-agent files alongside the nested ones', () => {
    expect(Object.keys(manifest.agents)).toContain('doer.md');
    expect(Object.keys(manifest.agents)).toContain('planner.md');
  });

  // The fleet-status Claude Code mod section must match the dev-mode manifest
  // (install.ts buildDevManifest) exactly, so the SEA binary and a dev/npm
  // install lay out the same plugin -- and never ship the authoring-only
  // generated type stubs, tests, or tsconfig.
  it('claudePlugins section ships the fleet-status and fleet-kb runtime files, same as the dev manifest', async () => {
    const seaSection = (manifest as unknown as { claudePlugins: Record<string, string> }).claudePlugins;
    expect(Object.keys(seaSection).sort()).toEqual([
      'fleet-kb/.claude-plugin/plugin.json',
      'fleet-kb/LICENSE',
      'fleet-kb/README.md',
      'fleet-kb/hooks/hooks.json',
      'fleet-kb/hooks/session-start.mjs',
      'fleet-kb/skills/kb/SKILL.md',
      'fleet-status/.claude-plugin/plugin.json',
      'fleet-status/hooks/hooks.json',
      'fleet-status/hooks/register.tsx',
      'fleet-status/types/index.d.ts',
    ]);
    const { _buildDevManifestForTest } = await import('../src/cli/install.js');
    expect(_buildDevManifestForTest(root).claudePlugins).toEqual(seaSection);
    const config = JSON.parse(readFileSync(configPath, 'utf-8'));
    for (const assetKey of Object.values(seaSection)) expect(config.assets[assetKey]).toBe(path.join(root, assetKey));
  });

  // fleet-gateway: the SEA manifest ships exactly what the dev-mode install ships (both come from the
  // same allowlist, never from a whole-tree copy), ws rides in the runtime node_modules, and no key,
  // deployment setting or state file is ever an asset.
  it('gatewayPackage, fleetGatewaySetupSkill and ws match the dev manifest, and ship nothing secret', async () => {
    const m = manifest as unknown as Record<string, Record<string, string>>;
    const { _buildDevManifestForTest } = await import('../src/cli/install.js');
    const dev = _buildDevManifestForTest(root) as unknown as Record<string, Record<string, string>>;
    expect(m.gatewayPackage['bin/fleet-gateway.mjs']).toBe('packages/apra-fleet-gateway/bin/fleet-gateway.mjs');
    expect(m.gatewayPackage).toEqual(dev.gatewayPackage);
    expect(m.fleetGatewaySetupSkill).toEqual(dev.fleetGatewaySetupSkill);
    const wsOf = (sec: Record<string, string>) => Object.fromEntries(Object.entries(sec).filter(([k]) => k.startsWith('ws/')));
    expect(Object.keys(wsOf(m.workflowRuntime))).toContain('ws/package.json');
    expect(wsOf(m.workflowRuntime)).toEqual(wsOf(dev.workflowRuntime));
    const config = JSON.parse(readFileSync(configPath, 'utf-8')) as { assets: Record<string, string> };
    const secret = /(^|\/)(keys\/|config\.env$|\.state\.env$|supervisor\.env$)|\.pem$/i;
    for (const [name, file] of Object.entries(config.assets)) {
      const n = String(name).replace(/\\/g, '/');
      if (!n.startsWith('packages/apra-fleet-gateway/')) continue;
      expect(secret.test(n) || (n.endsWith('/gateway.json') && !n.includes('/examples/')), n).toBe(false);
      expect(String(file)).toBe(path.join(root, n));
    }
  });
});
