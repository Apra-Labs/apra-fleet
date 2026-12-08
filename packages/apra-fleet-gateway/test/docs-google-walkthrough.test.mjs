// Follows docs/setup-azure.md, section "Use Google sign-in instead of Microsoft Entra ID", LITERALLY:
// every bash block of that section runs, in order, in a temporary HOME whose ~/.apra-fleet/gateway is
// this package (an installed layout), with the fake az on PATH (nothing reaches Azure). Placeholders
// are replaced by test values and the client secret is typed on stdin, as the operator would. Then
// the gateway runs from the files the steps wrote (with the fake relay and the fake Google standing in
// for the real services) and the documented admin signs in. A doc change that breaks the steps fails
// here. Needs bash (Git Bash on Windows); skipped with the reason otherwise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PKG_ROOT, mkTmp, rmTmp, sleep } from './helpers/common.mjs';
import { findBash } from './helpers/bash.mjs';
import { loadConfig } from '../src/config.mjs';
import { createGateway } from '../src/gateway.mjs';
import { startFakeSupervisor } from './helpers/fake-supervisor.mjs';
import { startFakeRelay } from './helpers/fake-azure-relay.mjs';
import { startFakeOidc, TEST_GOOGLE_CLIENT_ID, TEST_GOOGLE_CLIENT_SECRET } from './helpers/fake-oidc.mjs';
import { createBrowser } from './helpers/login-browser.mjs';

const bash = findBash();
const DOC = path.join(PKG_ROOT, 'docs', 'setup-azure.md');
const HEADING = '## Use Google sign-in instead of Microsoft Entra ID';

function googleSectionBlocks() {
  const text = fs.readFileSync(DOC, 'utf8').replace(/\r\n/g, '\n');
  const start = text.indexOf(`\n${HEADING}\n`);
  assert.ok(start >= 0, 'the Google section exists');
  const end = text.indexOf('\n## ', start + HEADING.length + 2);
  const section = text.slice(start, end);
  const blocks = [];
  const re = /\n```bash\n([\s\S]*?)\n```/g;
  for (let m = re.exec(section); m; m = re.exec(section)) blocks.push(m[1]);
  return blocks;
}

test('docs: the Google section of setup-azure.md, followed literally, gives a working Google sign-in', { skip: bash ? false : 'bash not found (Git Bash on Windows)', timeout: 300_000 }, async () => {
  const tmp = mkTmp('fleet-gateway-docs-google-');
  const home = path.join(tmp, 'home').split(path.sep).join('/');
  let fake, sup, relay, gw;
  try {
    // An installed layout: ~/.apra-fleet/gateway is this package (a junction on Windows: no admin needed).
    fs.mkdirSync(path.join(home, '.apra-fleet'), { recursive: true });
    fs.symlinkSync(PKG_ROOT, path.join(home, '.apra-fleet', 'gateway'), process.platform === 'win32' ? 'junction' : 'dir');
    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin);
    fs.copyFileSync(path.join(PKG_ROOT, 'test', 'azure-deploy', 'fake-az'), path.join(bin, 'az'));
    fs.chmodSync(path.join(bin, 'az'), 0o755);
    for (const p of ['project', 'project2']) fs.mkdirSync(path.join(tmp, p));
    const posix = (p) => p.split(path.sep).join('/');
    const env = {
      ...process.env, HOME: home, RETRY_SLEEP: '0', FAKE_RELAY_UNREG: '0', FAKE_AZ_LOG: posix(path.join(tmp, 'az.log')),
      FLEET_GATEWAY_HOME: '', AZURE_CONFIG_DIR: '', CONFIG_FILE: '', STATE_FILE: '', FLEET_GATEWAY_CLIENT_SECRET: '',
    };
    for (const k of ['MSYS_NO_PATHCONV', 'FLEET_GATEWAY_HOME', 'AZURE_CONFIG_DIR', 'CONFIG_FILE', 'STATE_FILE', 'IDENTITY_PROVIDER', 'GOOGLE_CLIENT_ID']) delete env[k];
    const preamble = [
      'set -euo pipefail',
      // Git Bash: a C:/ path in PATH would split at its colon; cygpath gives the /c/ form.
      `B='${posix(bin)}'; command -v cygpath >/dev/null 2>&1 && B="$(cygpath -u "$B")"; export PATH="$B:$PATH"`,
      'KIT=~/.apra-fleet/gateway/deploy/azure',
    ].join('\n');
    const sh = (script, input) => {
      const r = spawnSync(bash, ['-c', `${preamble}\n${script}`], { encoding: 'utf8', windowsHide: true, timeout: 120_000, env, input: input ?? '' });
      return { code: r.status, out: `${r.stdout}${r.stderr}` };
    };
    // Steps 1 and 2 of the guide (the part before the Google section): config.env from the example.
    let r = sh(`mkdir -p ~/.apra-fleet/gateway-home
cp "$KIT/config.example.env" ~/.apra-fleet/gateway-home/config.env
sed -i.bak -e 's/^TENANT_ID=.*/TENANT_ID=11111111-1111-1111-1111-111111111111/' -e 's/^SUBSCRIPTION_ID=.*/SUBSCRIPTION_ID=99999999-9999-9999-9999-999999999999/' ~/.apra-fleet/gateway-home/config.env
rm -f ~/.apra-fleet/gateway-home/config.env.bak`);
    assert.equal(r.code, 0, r.out);

    const subst = {
      '<client-id>': TEST_GOOGLE_CLIENT_ID,
      '<your-domain>': 'example.com',
      '<project folder>': posix(path.join(tmp, 'project')),
      '<its project>': posix(path.join(tmp, 'project2')),
    };
    const blocks = googleSectionBlocks();
    assert.ok(blocks.length >= 8, `found ${blocks.length} bash blocks`);
    const transcript = [];
    for (const raw of blocks) {
      let block = raw;
      for (const [k, v] of Object.entries(subst)) block = block.split(k).join(v);
      assert.ok(!/<[a-z][a-z -]*>/.test(block), `unreplaced placeholder in:\n${block}`);
      const typesSecret = block.includes('read -rs');
      r = sh(block, typesSecret ? `${TEST_GOOGLE_CLIENT_SECRET}\n` : '');
      transcript.push(`$ ${block}\n${r.out}`);
      assert.equal(r.code, 0, `block failed:\n${block}\n---\n${r.out}`);
    }
    const all = transcript.join('\n');
    assert.match(all, /not needed: IDENTITY_PROVIDER=google/);
    // The redirect URI is printed before the OAuth client (and its id) exists.
    assert.match(all, /OAuth client id : \[TODO\] not set yet/);
    assert.match(all, /authorised redirect URI to register on the OAuth client \(exactly\): https:\/\/myfleet-fleet-[0-9a-f]{5}\.servicebus\.windows\.net\/fleet\/_gateway\/login/);
    assert.match(all, /authorised redirect URI to register on the OAuth client \(exactly\): https:\/\/myfleet-fleet-[0-9a-f]{5}\.servicebus\.windows\.net\/build2\/_gateway\/login/);
    assert.ok(!all.includes(TEST_GOOGLE_CLIENT_SECRET), 'no step prints the secret');

    // What the steps left behind.
    const supDir = path.join(home, '.apra-fleet', 'gateway-home', 'supervisors', 'fleet');
    const secretFile = path.join(supDir, 'client-secret');
    assert.equal(fs.readFileSync(secretFile, 'utf8'), TEST_GOOGLE_CLIENT_SECRET, 'the secret file holds exactly the typed secret');
    if (process.platform !== 'win32') assert.equal(fs.statSync(secretFile).mode & 0o777, 0o600);
    assert.ok(fs.existsSync(path.join(supDir, 'keys', 'jwks.json')), 'the keys step ran');
    const written = fs.readFileSync(path.join(supDir, 'gateway.json'), 'utf8');
    assert.ok(!written.includes(TEST_GOOGLE_CLIENT_SECRET));
    const b2 = path.join(home, '.apra-fleet', 'gateway-home', 'supervisors', 'build2');
    assert.equal(fs.readFileSync(path.join(b2, 'client-secret'), 'utf8'), TEST_GOOGLE_CLIENT_SECRET);
    assert.match(fs.readFileSync(path.join(b2, 'gateway.json'), 'utf8'), /"hybridConnection": "build2"/);

    // Run the gateway from those files. The documented overrides point it at stand-ins: the fake relay
    // (instead of Azure), a fake supervisor on a free port, plain http for the test origin.
    fake = await startFakeOidc({ mode: 'google' });
    sup = await startFakeSupervisor({ jwksPath: path.join(supDir, 'keys', 'jwks.json'), issuer: 'fleet-gateway' });
    relay = await startFakeRelay({ hyco: 'fleet' });
    const origin = `http://127.0.0.1:${relay.port}`;
    const config = loadConfig({
      file: path.join(supDir, 'gateway.json'),
      env: { FLEET_GATEWAY_RELAY_URL_OVERRIDE: relay.listenUrl, FLEET_GATEWAY_SUPERVISOR_URL: sup.url, FLEET_GATEWAY_PUBLIC_ORIGIN: origin, FLEET_GATEWAY_COOKIE_SECURE: 'false' },
    });
    assert.equal(config.identity.preset, 'google');
    assert.deepEqual(config.identity.clientSecretSource, { kind: 'file', path: secretFile.split('/').join(path.sep) });
    config.transport.tokenMode = 'none'; // the fake relay needs no Azure token
    const logs = [];
    gw = createGateway(config, { fetchImpl: fake.fetch, log: (m) => logs.push(m), env: {} });
    await gw.start();
    await relay.waitListener(15_000);
    const loginPath = '/fleet/_gateway/login';
    fake.registerRedirectUri(`${origin}${loginPath}`);
    const signIn = async (user) => {
      const b = createBrowser({ origin, loginPath, providerFetch: fake.fetch });
      fake.signInAs(user);
      const first = await b.load(loginPath);
      const second = await b.load(await b.authorize(first.navigatedTo));
      const w = second.how === 'replace' ? await (await b.get('/fleet/api/whoami')).json() : null;
      return { second, roles: w?.claims?.roles };
    };
    assert.deepEqual((await signIn('docsAdmin')).roles, ['viewer', 'admin'], 'you@example.com: admin, plus the documented domain role');
    assert.deepEqual((await signIn('docsDomain')).roles, ['viewer'], 'colleague@example.com: GOOGLE_DOMAIN_ROLE=viewer');
    const outsider = await signIn('viewer'); // vera.viewer@example.org: outside GOOGLE_HOSTED_DOMAIN
    assert.match(outsider.second.status, /not in the organisation/);
    assert.ok(!logs.join('\n').includes(TEST_GOOGLE_CLIENT_SECRET));
  } finally {
    await gw?.stop(); await relay?.close(); await sup?.close(); await fake?.close();
    await sleep(100);
    // Remove the link to this package BEFORE the folder, and never delete through it.
    const link = path.join(home, '.apra-fleet', 'gateway');
    const isLink = () => { try { return fs.lstatSync(link) && true; } catch { return false; } };
    try { fs.unlinkSync(link); } catch { try { fs.rmdirSync(link); } catch { /* not created */ } }
    if (!isLink()) rmTmp(tmp);
  }
});
