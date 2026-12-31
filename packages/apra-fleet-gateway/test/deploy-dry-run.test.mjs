// The Azure deploy kit (deploy/azure) in DRY RUN against a fake `az` (test/azure-deploy): every
// script runs, nothing that changes anything is executed, and the gateway config file that
// 03-gateway-config.sh would write is a valid gateway configuration. Also: adding a second supervisor
// to an existing deployment (one namespace, its own hybrid connection, the same two Entra apps, its
// own port), and files an older kit left next to the scripts (reported loudly, never used). Azure is never contacted and
// the real az is never run. Needs bash (Git Bash on Windows); skipped with the reason otherwise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PKG_ROOT, mkTmp, rmTmp } from './helpers/common.mjs';
import { resolveConfig } from '../src/config.mjs';

function findBash() {
  if (process.platform === 'win32') {
    // Never the WSL launcher in System32: Git for Windows' bash only.
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs')]) {
      if (!base) continue;
      const p = path.join(base, 'Git', 'bin', 'bash.exe');
      if (fs.existsSync(p)) return p;
    }
    return null;
  }
  const r = spawnSync('bash', ['--version'], { encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? 'bash' : null;
}
const bash = findBash();

for (const appsExist of ['0', '1']) {
  test(`deploy kit dry run (${appsExist === '1' ? 'apps already registered' : 'first run'})`, { skip: bash ? false : 'bash not found (Git Bash on Windows)' }, () => {
    const tmp = mkTmp('fleet-gateway-deploy-');
    try {
      const out = path.join(tmp, 'out.txt');
      const r = spawnSync(bash, [path.join(PKG_ROOT, 'test', 'azure-deploy', 'dry-run.sh'), out], {
        encoding: 'utf8', windowsHide: true, timeout: 120_000,
        env: { ...process.env, FAKE_APPS_EXIST: appsExist, MSYS_NO_PATHCONV: '1' },
      });
      assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
      assert.match(r.stdout, /dry-run checks passed/);
      const text = fs.readFileSync(out, 'utf8');
      if (appsExist === '1') assert.match(text, /exists \(app id 44444444-4444-4444-4444-444444444444\): will UPDATE/);
      else assert.match(text, /does not exist: will CREATE/);
      // The config file 03-gateway-config.sh would write, as shown in its dry run.
      const json = text.split(/\r?\n/).filter((l) => l.startsWith('    | ')).map((l) => l.slice(6)).join('\n');
      const cfg = resolveConfig(JSON.parse(json), { base: tmp });
      assert.equal(cfg.transport.type, 'azure-relay');
      assert.equal(cfg.gateway.prefix, '/fleet');
      assert.match(cfg.gateway.publicOrigin, /^https:\/\/myfleet-fleet-[0-9a-f]{5}\.servicebus\.windows\.net$/);
      assert.equal(cfg.identity.issuer, 'https://login.microsoftonline.com/11111111-1111-1111-1111-111111111111/v2.0');
      assert.equal(cfg.identity.audience, '44444444-4444-4444-4444-444444444444');
      assert.equal(cfg.identity.clientId, '66666666-6666-6666-6666-666666666666');
      assert.equal(cfg.gateway.sse, 'refuse204');
      // The redirect URI 02-entra.sh registers is the one the gateway sends.
      assert.ok(text.includes(`${cfg.gateway.publicOrigin}/fleet/_gateway/login`));
    } finally { rmTmp(tmp); }
  });
}

function runScenario(scenario, tmp) {
  const out = path.join(tmp, 'out.txt');
  const r = spawnSync(bash, [path.join(PKG_ROOT, 'test', 'azure-deploy', 'dry-run.sh'), out], {
    encoding: 'utf8', windowsHide: true, timeout: 120_000,
    env: { ...process.env, SCENARIO: scenario, MSYS_NO_PATHCONV: '1' },
  });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /dry-run checks passed/);
  return fs.readFileSync(out, 'utf8');
}

test('deploy kit dry run: add a second supervisor to an existing deployment', { skip: bash ? false : 'bash not found (Git Bash on Windows)' }, () => {
  const tmp = mkTmp('fleet-gateway-deploy-');
  try {
    const text = runScenario('second', tmp);
    // Only the 03 section holds the config file of the added supervisor.
    const section = text.slice(text.indexOf('03-gateway-config.sh --hyco build2 --supervisor-url'));
    const json = section.split(/\r?\n/).filter((l) => l.startsWith('    | ')).map((l) => l.slice(6)).join('\n');
    const cfg = resolveConfig(JSON.parse(json), { base: tmp });
    assert.equal(cfg.gateway.prefix, '/build2');
    assert.equal(cfg.supervisor.url, 'http://127.0.0.1:8788');
    assert.equal(cfg.identity.clientId, '66666666-6666-6666-6666-666666666666');
    assert.match(cfg.gateway.publicOrigin, /^https:\/\/myfleet-fleet-[0-9a-f]{5}\.servicebus\.windows\.net$/);
    assert.ok(text.includes(`${cfg.gateway.publicOrigin}/build2/_gateway/login`));
    assert.ok(text.includes(`${cfg.gateway.publicOrigin}/fleet/_gateway/login`), 'the first supervisor keeps its redirect URI');
  } finally { rmTmp(tmp); }
});

test('deploy kit: files an older version left next to the scripts are reported, never used', { skip: bash ? false : 'bash not found (Git Bash on Windows)' }, () => {
  const tmp = mkTmp('fleet-gateway-deploy-');
  try { runScenario('legacy', tmp); } finally { rmTmp(tmp); }
});

// Each check stops at its first match. With a pipe into grep -q and pipefail, the writer still
// holding more than a pipe buffer of input dies of SIGPIPE and the match reads as "not found".
test('deploy kit: a match at the start of a long listing is still found', { skip: bash ? false : 'bash not found (Git Bash on Windows)' }, () => {
  const kit = path.join(PKG_ROOT, 'deploy', 'azure');
  const line = (file, re) => {
    const found = fs.readFileSync(path.join(kit, file), 'utf8').split('\n').map((l) => re.exec(l)).filter(Boolean);
    assert.equal(found.length, 1, `${file}: the check was not found exactly once`);
    return found[0][1];
  };
  const checks = [
    `ROLES="$BIG"; ${line('00-prereqs.sh', /^\s*(has\(\) \{.*\})$/)}; has match`,
    `EXISTING="$BIG"; HYCO_NAME=match; ${line('01-infra.sh', /^\s*if (.*"\$HYCO_NAME".*); then$/)}`,
    `OUT="already exists$BIG"; ${line('02-entra.sh', /^\s*elif (.*already exists.*); then say/)}`,
  ];
  for (const check of checks) {
    const script = `set -euo pipefail\nBIG="match"$'\\n'"$(head -c 400000 /dev/zero | tr '\\0' 'x' | fold -w 100)"\n${check} && echo FOUND || echo MISSED\n`;
    const r = spawnSync(bash, ['-c', script], { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
    assert.equal(r.stdout.trim(), 'FOUND', `${check}\n${r.stderr}`);
  }
});
