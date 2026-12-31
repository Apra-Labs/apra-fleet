/**
 * fleet-gateway shipping (`apra-fleet install` -> ~/.apra-fleet/gateway).
 *
 * SECURITY: the gateway is shipped from an explicit allowlist (GATEWAY_SHIP_ALLOWLIST in
 * src/cli/install.ts, mirrored in scripts/gen-sea-config.mjs). A checkout that ran the Azure deploy
 * kit can hold a live private signing key and deployment files (deploy/azure/keys/, config.env,
 * .state.env, gateway.json); none of them may ever enter a manifest or a binary. These tests only
 * list file NAMES; they never read a key or config file.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  buildDevManifest,
  collectGatewayShipFiles,
  isGatewaySecretPath,
  GATEWAY_SHIP_ALLOWLIST,
} from '../src/cli/install.js';
import { extractGatewayAssets, extractPackageTree, GATEWAY_EXECUTABLE_RE } from '../src/cli/workflow-assets.js';

const root = path.resolve(__dirname, '..');

/** A key, a deployment's settings or local state, anywhere except examples/. */
function looksSecret(rel: string): boolean {
  return /(^|\/)keys\//.test(rel)
    || /\.(pem|key|pfx|p12)$/i.test(rel)
    || /(^|\/)config\.env$/.test(rel)
    || /(^|\/)\.state\.env$/.test(rel)
    || /(^|\/)supervisor\.env$/.test(rel)
    || (/(^|\/)gateway\.json$/.test(rel) && !rel.startsWith('examples/'));
}

function mkTmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
function touch(base: string, rel: string, content = 'x'): void {
  const p = path.join(base, ...rel.split('/'));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

describe('fleet-gateway ship allowlist', () => {
  it('collects the runtime, the deploy kit and the setup docs from this checkout, and nothing secret', () => {
    const files = collectGatewayShipFiles(root);
    const keys = Object.keys(files);
    for (const required of [
      'package.json', 'README.md', 'bin/fleet-gateway.mjs', 'src/gateway.mjs', 'src/config.mjs', 'web/login.html',
      'deploy/azure/lib.sh', 'deploy/azure/00-prereqs.sh', 'deploy/azure/01-infra.sh', 'deploy/azure/02-entra.sh',
      'deploy/azure/03-gateway-config.sh', 'deploy/azure/04-verify.sh', 'deploy/azure/entra-bodies.mjs',
      'deploy/azure/infra/main.json', 'deploy/azure/config.example.env', 'deploy/azure/README.md',
      'examples/entra-azure-relay.json', 'docs/setup-azure.md',
    ]) expect(keys).toContain(required);
    for (const k of keys) {
      expect(looksSecret(k), `would ship ${k}`).toBe(false);
      expect(k.startsWith('test/') || k.startsWith('skills/') || k.includes('node_modules/'), k).toBe(false);
      expect(files[k]).toBe(`packages/apra-fleet-gateway/${k}`);
    }
  });

  it('never collects a key, config or state file, even inside an allowlisted folder', () => {
    const tmp = mkTmp('gw-allowlist-');
    try {
      const pkg = path.join(tmp, 'packages', 'apra-fleet-gateway');
      const shipped = [
        'package.json', 'README.md', 'bin/fleet-gateway.mjs', 'src/a.mjs', 'src/sub/b.mjs', 'web/login.html',
        'deploy/azure/01-infra.sh', 'deploy/azure/entra-bodies.mjs', 'deploy/azure/infra/main.json',
        'deploy/azure/config.example.env', 'deploy/azure/README.md', 'examples/entra-lan.json', 'docs/setup-azure.md',
      ];
      const planted = [
        // the deploy kit's local files from an older layout, and the gateway's key folder
        'deploy/azure/config.env', 'deploy/azure/.state.env', 'deploy/azure/gateway.json',
        'deploy/azure/keys/gateway-private.pem', 'deploy/azure/keys/jwks.json',
        // the same names hidden inside allowlisted folders
        'src/keys/jwks.json', 'src/gateway.json', 'src/config.env', 'src/.state.env', 'src/x.pem', 'src/.env',
        'bin/supervisor.env', 'web/cert.key', 'deploy/azure/infra/gateway-private.pem', 'deploy/azure/infra/.hidden/a.json',
        'src/node_modules/ws/index.js',
        // not on the allowlist at all
        'deploy/azure/notes.txt', 'deploy/azure/supervisors/fleet/gateway.json', 'test/t.test.mjs',
        'docs/internal.md', 'skills/fleet-gateway-setup/SKILL.md', 'keys/gateway-private.pem', 'gateway.json',
      ];
      for (const f of [...shipped, ...planted]) touch(pkg, f);
      const got = Object.keys(collectGatewayShipFiles(tmp)).sort();
      expect(got).toEqual([...shipped].sort());
      for (const f of planted) expect(got).not.toContain(f);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('isGatewaySecretPath recognises keys, settings and state files', () => {
    for (const p of ['keys/a.json', 'deploy/azure/keys/gateway-private.pem', 'x.pem', 'config.env', 'a/.state.env',
      'gateway.json', 'supervisors/fleet/supervisor.env', '.env', 'a/.git/config', 'c.pfx']) {
      expect(isGatewaySecretPath(p), p).toBe(true);
    }
    for (const p of ['bin/fleet-gateway.mjs', 'deploy/azure/config.example.env', 'examples/entra-lan.json', 'src/keys.mjs']) {
      expect(isGatewaySecretPath(p), p).toBe(false);
    }
  });

  it('scripts/gen-sea-config.mjs (SEA build) uses the same allowlist as the dev-mode install', () => {
    const src = fs.readFileSync(path.join(root, 'scripts', 'gen-sea-config.mjs'), 'utf8');
    const m = src.match(/const GATEWAY_SHIP_ALLOWLIST = \[([\s\S]*?)\];/);
    expect(m, 'GATEWAY_SHIP_ALLOWLIST not found in gen-sea-config.mjs').not.toBeNull();
    const seaList = [...m![1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
    expect(seaList).toEqual([...GATEWAY_SHIP_ALLOWLIST]);
    // The secret filter is the same code in both (modulo TypeScript annotations).
    const body = (s: string) => {
      const i = s.indexOf('function isGatewaySecretPath(');
      return s.slice(s.indexOf('{', i), s.indexOf('\n}\n', i)).replace(/: string|: boolean/g, '').replace(/\s+/g, ' ');
    };
    expect(body(src)).toBe(body(fs.readFileSync(path.join(root, 'src', 'cli', 'install.ts'), 'utf8')));
  });
});

describe('dev-mode manifest: gateway sections', () => {
  const manifest = buildDevManifest(root);

  it('ships the gateway package, ws in the runtime node_modules, and the setup skill', () => {
    expect(manifest.gatewayPackage?.['bin/fleet-gateway.mjs']).toBe('packages/apra-fleet-gateway/bin/fleet-gateway.mjs');
    expect(Object.keys(manifest.workflowRuntime ?? {})).toContain('ws/package.json');
    expect(manifest.fleetGatewaySetupSkill?.['SKILL.md']).toBe('packages/apra-fleet-gateway/skills/fleet-gateway-setup/SKILL.md');
    const skill = fs.readFileSync(path.join(root, manifest.fleetGatewaySetupSkill!['SKILL.md']), 'utf8');
    expect(skill).toMatch(/^---\nname: fleet-gateway-setup\ndescription: .+\n---\n/);
  });

  it('every section value is a root-relative path that exists, and no section ships a secret', () => {
    for (const [k, v] of Object.entries(manifest.gatewayPackage ?? {})) {
      expect(fs.existsSync(path.join(root, v)), v).toBe(true);
      expect(looksSecret(k), k).toBe(false);
    }
    const all = Object.values(manifest).flatMap((sec) => (sec && typeof sec === 'object' ? Object.values(sec as Record<string, string>) : []));
    for (const v of all) {
      if (!String(v).startsWith('packages/apra-fleet-gateway/')) continue;
      expect(looksSecret(String(v).slice('packages/apra-fleet-gateway/'.length)), String(v)).toBe(false);
    }
  });
});

describe('extractGatewayAssets', () => {
  it('lays out a runnable gateway: <base>/gateway resolves ws from <base>/node_modules', () => {
    const base = mkTmp('gw-install-');
    try {
      const manifest = buildDevManifest(root);
      const read = (key: string) => fs.readFileSync(path.join(root, key));
      // The ws part of the runtime node_modules, laid out the way extractWorkflowSubsystemAssets does it.
      const ws: Record<string, string> = {};
      for (const [k, v] of Object.entries(manifest.workflowRuntime ?? {})) if (k.startsWith('ws/')) ws[k.slice(3)] = v;
      extractPackageTree(path.join(base, 'node_modules', 'ws'), ws, 'node_modules/ws', read);
      expect(extractGatewayAssets({ manifest, extractAssetBuffer: read, destDir: path.join(base, 'gateway') })).toBe(true);
      expect(fs.existsSync(path.join(base, 'gateway', 'bin', 'fleet-gateway.mjs'))).toBe(true);
      expect(fs.existsSync(path.join(base, 'gateway', 'deploy', 'azure', '01-infra.sh'))).toBe(true);
      expect(fs.existsSync(path.join(base, 'gateway', 'docs', 'setup-azure.md'))).toBe(true);
      expect(fs.existsSync(path.join(base, 'gateway', 'deploy', 'azure', 'keys'))).toBe(false);
      expect(fs.existsSync(path.join(base, 'gateway', 'deploy', 'azure', 'config.env'))).toBe(false);
      if (process.platform !== 'win32') {
        // Assets carry no mode: the deploy scripts and the CLI must come out executable.
        for (const rel of ['deploy/azure/00-prereqs.sh', 'deploy/azure/03-gateway-config.sh', 'bin/fleet-gateway.mjs']) {
          expect(fs.statSync(path.join(base, 'gateway', ...rel.split('/'))).mode & 0o111, rel).toBe(0o111);
        }
        expect(fs.statSync(path.join(base, 'gateway', 'deploy', 'azure', 'README.md')).mode & 0o111).toBe(0);
      }
      // --help imports the whole gateway (including ws) from the installed layout.
      const r = spawnSync(process.execPath, [path.join(base, 'gateway', 'bin', 'fleet-gateway.mjs'), '--help'], {
        encoding: 'utf8', cwd: base, timeout: 60_000,
      });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain('Usage: fleet-gateway <command>');
      // A re-install replaces the directory wholesale (nothing stale survives in it).
      fs.writeFileSync(path.join(base, 'gateway', 'stale.txt'), 'x');
      extractGatewayAssets({ manifest, extractAssetBuffer: read, destDir: path.join(base, 'gateway') });
      expect(fs.existsSync(path.join(base, 'gateway', 'stale.txt'))).toBe(false);
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });

  it('marks exactly the deploy scripts and the CLI entry as executable', () => {
    const keys = Object.keys(buildDevManifest(root).gatewayPackage ?? {});
    const exec = keys.filter((k) => GATEWAY_EXECUTABLE_RE.test(k)).sort();
    expect(exec).toContain('bin/fleet-gateway.mjs');
    expect(exec).toContain('deploy/azure/01-infra.sh');
    expect(exec).toContain('deploy/azure/lib.sh');
    for (const k of exec) expect(k.endsWith('.sh') || k === 'bin/fleet-gateway.mjs', k).toBe(true);
  });

  it('warns and does nothing for a manifest without gateway assets', () => {
    const warnings: string[] = [];
    const base = mkTmp('gw-install-');
    try {
      const ok = extractGatewayAssets({ manifest: {}, extractAssetBuffer: () => Buffer.alloc(0), destDir: path.join(base, 'gateway'), warn: (m) => warnings.push(m) });
      expect(ok).toBe(false);
      expect(warnings.join('\n')).toContain('no fleet-gateway assets');
      expect(fs.existsSync(path.join(base, 'gateway'))).toBe(false);
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
});
