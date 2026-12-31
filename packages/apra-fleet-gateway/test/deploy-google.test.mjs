// The Azure deploy kit with GOOGLE sign-in (Azure Relay stays the transport), in DRY RUN against the
// fake az (test/azure-deploy/dry-run-google.sh): 00 skips the Entra checks, 02 refuses, 03 writes the
// google preset with the role assignments and tells the operator where the client secret goes (it never
// reads or writes one), 04 adapts; a second supervisor; loud refusals. The config 03 would write is
// a valid gateway configuration. Needs bash (Git Bash on Windows); skipped with the reason otherwise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PKG_ROOT, mkTmp, rmTmp } from './helpers/common.mjs';
import { findBash } from './helpers/bash.mjs';
import { resolveConfig } from '../src/config.mjs';
import { CLIENT_SECRET_ENV } from '../src/client-secret.mjs';

const bash = findBash();
const skip = bash ? false : 'bash not found (Git Bash on Windows)';

function scenario(name, tmp) {
  const out = path.join(tmp, 'out.txt');
  const r = spawnSync(bash, [path.join(PKG_ROOT, 'test', 'azure-deploy', 'dry-run-google.sh'), out], {
    encoding: 'utf8', windowsHide: true, timeout: 180_000, env: { ...process.env, SCENARIO: name, MSYS_NO_PATHCONV: '1' },
  });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /dry-run checks passed/);
  return fs.readFileSync(out, 'utf8');
}
const configIn = (section) => JSON.parse(section.split(/\r?\n/).filter((l) => l.startsWith('    | ')).map((l) => l.slice(6)).join('\n'));
const resolve = (raw, tmp) => resolveConfig(raw, { base: tmp, env: { [CLIENT_SECRET_ENV]: 'TEST-placeholder-secret' } });

test('deploy kit dry run, google: first supervisor from config.env and google-roles.txt', { skip }, () => {
  const tmp = mkTmp('fleet-gateway-deploy-google-');
  try {
    const text = scenario('first', tmp);
    const section = text.slice(text.indexOf('################ 03-gateway-config.sh'), text.indexOf('################ 04-verify.sh'));
    const cfg = resolve(configIn(section), tmp);
    assert.equal(cfg.identity.preset, 'google');
    assert.equal(cfg.identity.issuer, 'https://accounts.google.com');
    assert.equal(cfg.identity.hostedDomain, 'example.com');
    assert.deepEqual([...cfg.identity.assignments.emails], [['ada.admin@example.com', 'admin'], ['otto.operator@example.com', 'operator'], ['olga.operator@example.com', 'operator']]);
    assert.deepEqual([...cfg.identity.assignments.domains], [['example.com', 'viewer']]);
    assert.equal(cfg.transport.type, 'azure-relay');
    assert.equal(cfg.gateway.prefix, '/fleet');
    assert.equal(cfg.gateway.sse, 'refuse204');
    assert.ok(text.includes(`${cfg.gateway.publicOrigin}/fleet/_gateway/login`), 'the redirect URI to register is the one the gateway sends');
    assert.equal(cfg.identity.clientSecretSource.kind, 'env');
    // Without a secret the written config does not start: the operator must put it in place first.
    assert.throws(() => resolveConfig(configIn(section), { base: tmp, env: {} }), /needs an OAuth client secret/);
  } finally { rmTmp(tmp); }
});

test('deploy kit dry run, google: everything from 03 flags', { skip }, () => {
  const tmp = mkTmp('fleet-gateway-deploy-google-');
  try {
    const cfg = resolve(configIn(scenario('flags', tmp)), tmp);
    assert.deepEqual([...cfg.identity.assignments.emails], [['vera.viewer@example.org', 'viewer'], ['ada.admin@example.com', 'admin']]);
    assert.equal(cfg.identity.hostedDomain, undefined);
  } finally { rmTmp(tmp); }
});

test('deploy kit dry run, google: add a second supervisor (same OAuth client, one more redirect URI)', { skip }, () => {
  const tmp = mkTmp('fleet-gateway-deploy-google-');
  try {
    const text = scenario('second', tmp);
    const cfg = resolve(configIn(text.slice(text.indexOf('################ 03-gateway-config.sh'))), tmp);
    assert.equal(cfg.gateway.prefix, '/build2');
    assert.equal(cfg.supervisor.url, 'http://127.0.0.1:8788');
    assert.equal(cfg.identity.clientId, '123456789012-testclientabc.apps.googleusercontent.com');
    assert.ok(text.includes(`${cfg.gateway.publicOrigin}/build2/_gateway/login`));
  } finally { rmTmp(tmp); }
});

test('deploy kit, google: bad settings are refused loudly', { skip }, () => {
  const tmp = mkTmp('fleet-gateway-deploy-google-');
  try { scenario('invalid', tmp); } finally { rmTmp(tmp); }
});
