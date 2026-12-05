// The fleet-gateway command line: usage, `keys`, `check`, and loud refusal of bad configuration.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startFakeSupervisor } from './helpers/fake-supervisor.mjs';
import { startDevIdp, DEV_AUDIENCE } from './helpers/dev-idp.mjs';
import { runCli, writeConfig, mkTmp, rmTmp, freePort } from './helpers/common.mjs';

describe('fleet-gateway CLI', () => {
  let tmp, idp, sup, cfg;

  before(async () => {
    tmp = mkTmp('fleet-gateway-cli-');
    idp = await startDevIdp();
    sup = await startFakeSupervisor({ jwksPath: path.join(tmp, 'keys', 'jwks.json'), issuer: 'gw-test' });
    cfg = writeConfig(tmp, {
      supervisor: { url: sup.url },
      gateway: { issuer: 'gw-test' },
      identity: { preset: 'dev', issuer: idp.issuer, audience: DEV_AUDIENCE },
      transport: { type: 'listen' },
    });
  });
  after(async () => {
    await sup?.close();
    await idp?.close();
    rmTmp(tmp);
  });

  test('usage: no command is an error, --help is not', async () => {
    const a = await runCli([]);
    assert.equal(a.code, 2);
    assert.match(a.out, /Usage: fleet-gateway <command>/);
    const b = await runCli(['--help']);
    assert.equal(b.code, 0);
    assert.match(b.out, /FLEET_GATEWAY_SUPERVISOR_URL/);
    assert.equal((await runCli(['frobnicate', '--config', cfg])).code, 2);
    const c = await runCli(['keys']);
    assert.equal(c.code, 2);
    assert.match(c.out, /--config <file.json> is required/);
  });

  test('keys: creates the key pair once and prints the jwks.json path and the supervisor command lines', async () => {
    const a = await runCli(['keys', '--config', cfg]);
    assert.equal(a.code, 0, a.out);
    const jwksPath = path.join(tmp, 'keys', 'jwks.json');
    assert.match(a.out, /created a new signing key, kid [\w-]{43}/);
    assert.ok(a.out.includes(`public JWKS for the supervisor: ${jwksPath}`));
    assert.ok(a.out.includes('FLEET_SUPERVISOR_AUTH=trusted-front FLEET_SUPERVISOR_FRONT_JWKS='));
    assert.ok(a.out.includes('FLEET_SUPERVISOR_FRONT_ISSUER=gw-test node '), a.out);
    assert.match(a.out, /serve\.mjs'?( --port \d+)? --beads-dir <project>/, a.out);
    assert.ok(a.out.includes('--auth trusted-front --front-jwks'));
    assert.ok(!/PRIVATE KEY/.test(a.out));
    assert.ok(fs.existsSync(jwksPath));
    const b = await runCli(['keys', '--config', cfg]);
    assert.equal(b.code, 0);
    assert.match(b.out, /existing signing key/);
  });

  test('check: supervisor health and provider discovery pass; an unreachable supervisor or provider fails with status 1', async () => {
    const ok = await runCli(['check', '--config', cfg]);
    assert.equal(ok.code, 0, ok.out);
    assert.match(ok.out, /\[ OK \] supervisor answers GET http:\/\/127.0.0.1:\d+\/api\/health/);
    assert.match(ok.out, new RegExp(`\\[ OK \\] identity provider discovery: issuer ${idp.issuer.replace(/[.]/g, '\\.')}`));
    assert.match(ok.out, /sign-in redirect URI to register at the provider: http:\/\/127.0.0.1:8790\/_gateway\/login/);
    assert.match(ok.out, /\[ OK \] signing key present/);
    const dead = await freePort();
    const bad = await runCli(['check', '--config', cfg], { env: { FLEET_GATEWAY_SUPERVISOR_URL: `http://127.0.0.1:${dead}` } });
    assert.equal(bad.code, 1);
    assert.match(bad.out, /\[FAIL\] supervisor at/);
    assert.match(bad.out, /environment overrides applied: FLEET_GATEWAY_SUPERVISOR_URL/);
    const cfg2 = writeConfig(tmp, {
      supervisor: { url: sup.url },
      identity: { preset: 'dev', issuer: `http://127.0.0.1:${dead}`, audience: DEV_AUDIENCE },
      transport: { type: 'listen' },
    }, 'dead-idp.json');
    const noIdp = await runCli(['check', '--config', cfg2]);
    assert.equal(noIdp.code, 1);
    assert.match(noIdp.out, /\[FAIL\] identity provider discovery/);
  });

  test('check: a supervisor that is not in trusted-front mode (or predates it) fails the check', async () => {
    assert.match((await runCli(['check', '--config', cfg])).out, /\[ OK \] supervisor auth mode: trusted-front/);
    for (const [mode, re] of [['none', /\[FAIL\] supervisor auth mode is "none", not trusted-front/], [null, /\[FAIL\] the supervisor has no \/api\/whoami/]]) {
      const other = await startFakeSupervisor({ jwksPath: path.join(tmp, 'keys', 'jwks.json'), issuer: 'gw-test', mode });
      try {
        const r = await runCli(['check', '--config', cfg], { env: { FLEET_GATEWAY_SUPERVISOR_URL: other.url } });
        assert.equal(r.code, 1, r.out);
        assert.match(r.out, re);
      } finally { await other.close(); }
    }
  });

  test('run refuses bad configuration before binding anything, naming the setting', async () => {
    const cases = [
      [{ supervisor: { url: 'http://192.0.2.10:8787' }, identity: { preset: 'dev', issuer: idp.issuer }, transport: { type: 'listen' } }, /supervisor.url must be http:\/\/127.0.0.1/],
      [{ identity: { preset: 'dev', issuer: idp.issuer }, transport: { type: 'listen', hots: 'x' } }, /unknown setting transport.hots/],
      [{ identity: { preset: 'dev', issuer: idp.issuer }, transport: { type: 'listen', host: '0.0.0.0' } }, /--public/],
    ];
    for (const [i, [c, re]] of cases.entries()) {
      const f = writeConfig(tmp, c, `bad-${i}.json`);
      const r = await runCli(['run', '--config', f]);
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, re);
    }
  });
});
