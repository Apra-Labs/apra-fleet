// Unit tests: role mapping, sign-in page helpers (return path, PKCE), configuration validation and
// presets, the generic OpenID Connect verifier (provider-shaped tokens with an in-memory provider),
// gateway keys and tokens, and front behaviours that need no network.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { parseRoleMap, mapRoles } from '../src/roles.mjs';
import { safeReturn, sameOriginUrl, pkceChallenge, randomString, buildAuthorizeUrl, tokenRequestBody, parseCallback, pickToken } from '../web/login-lib.js';
import { resolveConfig, loadConfig, supervisorCommand, defaultSupervisorServe, ConfigError } from '../src/config.mjs';
import { createOidcVerifier, normalizeOidcConfig } from '../src/identity/oidc.mjs';
import { resolveIdentity } from '../src/identity/presets/index.mjs';
import { loadOrCreateKeys, signAssertion, signSession, verifySession, SESSION_AUDIENCE } from '../src/keys.mjs';
import { createFront, isLocalOnly, isValidPrefix } from '../src/front.mjs';
import { createSupervisorModeGuard } from '../src/gateway.mjs';
import { signRs256 } from './helpers/dev-idp.mjs';
import { mkTmp, rmTmp, listen, sleep, writeConfig } from './helpers/common.mjs';

const nowS = () => Math.floor(Date.now() / 1000);

/** A stand-in for the response front.handle writes to: `out` collects it, `finished` settles when it ends. */
function fakeResponse(limitMs = 10_000) {
  const res = new EventEmitter();
  const out = { status: 0, body: '' };
  // Created before handle is called: a refusal can finish before handle returns.
  const finished = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the response did not finish within ${limitMs} ms (status ${out.status})`)), limitMs);
    res.once('finish', () => { clearTimeout(timer); resolve(); });
  });
  res.headersSent = false;
  res.writeHead = (s) => { out.status = s; res.headersSent = true; };
  res.write = (c) => { out.body += c; return true; };
  res.end = (c) => { if (c) out.body += c; res.emit('finish'); };
  res.destroy = () => {};
  return { res, out, finished };
}

/** Close a test's upstream server even when an assertion failed: left open, it keeps the whole file running. */
const closeAfter = (t, server) => t.after(() => { server.closeAllConnections(); server.close(); });

describe('role mapping', () => {
  test('roleMap parsing and mapping', () => {
    const def = parseRoleMap(undefined);
    assert.deepEqual(mapRoles(['fleet.admin', 'fleet.viewer', 'other'], def), ['viewer', 'admin']);
    assert.deepEqual(mapRoles([], def), []);
    assert.deepEqual(mapRoles(undefined, def), []);
    assert.deepEqual(mapRoles(['constructor', '__proto__', 'toString'], def), [], 'no prototype keys');
    assert.throws(() => parseRoleMap({ x: 'root' }), /must be one of/);
    assert.throws(() => parseRoleMap('[1]'), /JSON object/);
    assert.throws(() => parseRoleMap('{nope'), /not valid JSON/);
    assert.throws(() => parseRoleMap({}), /empty/);
    assert.deepEqual(mapRoles(['a', 'b'], parseRoleMap({ a: 'operator', b: 'operator' })), ['operator']);
    assert.deepEqual(mapRoles(['fleet-admin'], parseRoleMap('{"fleet-admin":"admin"}')), ['admin']);
  });
});

describe('sign-in page helpers', () => {
  test('return path validation, published under a prefix', () => {
    const ok = ['/hc1/', '/hc1', '/hc1/sprints/1/live?tab=x', '/hc1?x=1'];
    for (const r of ok) assert.equal(safeReturn(r, '/hc1'), r);
    const origin = 'https://gw.example.test';
    for (const r of ok) assert.equal(sameOriginUrl(r, origin), origin + r, 'a valid return path reaches the redirect sink unchanged');
    for (const [r, want] of [['//evil.example.test/x', '/evil.example.test/x'], ['/\\evil', '/evil'], ['https://evil.example.test', '/https://evil.example.test'],
      ['', '/'], ['/../../x', '/x']]) {
      assert.equal(sameOriginUrl(r, origin), origin + want, r);
    }
    const bad = ['', 'https://evil.example.test/', '//evil.example.test/hc1/', '/\\evil.example.test', '/hc1\\..\\x', '/hc2/x',
      '/hc1/../hc2/x', '/hc1/%2e%2e/hc2', '/hc1/_gateway/login?return=x', '/hc1/_gateway/session', '/hc1/_gateway', 'javascript:alert(1)',
      '/hc10/x', '/hc1/a b', '/hc1/a\tb', `/hc1/${'a'.repeat(2100)}`, null, 42];
    for (const r of bad) assert.equal(safeReturn(r, '/hc1'), '/hc1/', String(r).slice(0, 40));
  });

  test('return path validation, served at the root', () => {
    for (const r of ['/', '/sprints/1/live?tab=x', '/?x=1']) assert.equal(safeReturn(r, ''), r);
    for (const r of ['', '//evil.example.test/', 'https://evil.example.test/', '/_gateway/login', '/_gateway', '/\\x', '/a/../_gateway/session']) {
      assert.equal(safeReturn(r, ''), '/', r);
    }
  });

  test('PKCE challenge (RFC 7636 appendix B vector), random strings, authorize URL and token request', async () => {
    assert.equal(await pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
    const v = randomString(32);
    assert.match(v, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(randomString(32), v);
    const cfg = { authorizationEndpoint: 'https://idp.example.test/authorize?x=1', clientId: 'client-1', redirectUri: 'https://gw.example.test/hc1/_gateway/login', scopes: 'openid profile api://x/y', prompt: 'select_account' };
    const u = new URL(buildAuthorizeUrl(cfg, { state: 'st', challenge: 'ch', nonce: 'no' }));
    assert.equal(u.origin + u.pathname, 'https://idp.example.test/authorize');
    const q = Object.fromEntries(u.searchParams);
    assert.deepEqual(q, {
      x: '1', client_id: 'client-1', response_type: 'code', redirect_uri: cfg.redirectUri, scope: cfg.scopes, state: 'st', nonce: 'no',
      code_challenge: 'ch', code_challenge_method: 'S256', response_mode: 'query', prompt: 'select_account',
    });
    assert.equal(tokenRequestBody(cfg, 'the-code', 'the-verifier').toString(),
      `grant_type=authorization_code&client_id=client-1&code=the-code&redirect_uri=${encodeURIComponent(cfg.redirectUri)}&code_verifier=the-verifier`);
    assert.equal(parseCallback('?return=/x'), null);
    assert.deepEqual(parseCallback('?code=c&state=s'), { code: 'c', state: 's', error: '', errorDescription: '' });
    assert.equal(parseCallback('?error=access_denied&error_description=no').error, 'access_denied');
  });

  test('token choice: access token by default; ID token only with a matching nonce', () => {
    const idTok = (nonce) => `h.${Buffer.from(JSON.stringify({ nonce })).toString('base64url')}.s`;
    assert.equal(pickToken({ loginToken: 'access' }, { access_token: 'A', id_token: idTok('n') }, 'n'), 'A');
    assert.throws(() => pickToken({ loginToken: 'access' }, { id_token: idTok('n') }, 'n'), /no access token/);
    assert.equal(pickToken({ loginToken: 'id' }, { id_token: idTok('n') }, 'n'), idTok('n'));
    assert.throws(() => pickToken({ loginToken: 'id' }, { id_token: idTok('other') }, 'n'), /nonce/);
    assert.throws(() => pickToken({ loginToken: 'id' }, {}, 'n'), /no ID token/);
  });
});

describe('configuration', () => {
  const dev = { preset: 'dev', issuer: 'http://127.0.0.1:5057' };
  const listen = { type: 'listen' };
  const relay = { type: 'azure-relay', namespace: 'ns-example.servicebus.windows.net', hybridConnection: 'fleet' };
  const cfg = (o) => resolveConfig({ identity: dev, transport: listen, ...o }, { base: os.tmpdir() });
  const err = (o, re) => assert.throws(() => cfg(o), (e) => e instanceof ConfigError && re.test(e.message), re.toString());

  test('defaults: loopback listener on 8790, root prefix, supervisor 127.0.0.1:8787, sse pass, Secure cookies', () => {
    const c = cfg({});
    assert.deepEqual(c.transport, { type: 'listen', host: '127.0.0.1', port: 8790, public: false, tls: null });
    assert.equal(c.gateway.prefix, '');
    assert.equal(c.gateway.publicOrigin, 'http://127.0.0.1:8790');
    assert.equal(c.gateway.issuer, 'fleet-gateway');
    assert.equal(c.gateway.audience, 'fleet-supervisor');
    assert.equal(c.gateway.sse, 'pass');
    assert.equal(c.gateway.cookieSecure, true);
    assert.equal(c.gateway.keyDir, path.join(os.tmpdir(), 'keys'));
    assert.equal(c.supervisor.url, 'http://127.0.0.1:8787');
    assert.equal(c.identity.loginMode, 'dev');
  });

  test('azure-relay: prefix from the hybrid connection, https origin from the namespace, SSE refused', () => {
    const c = cfg({ transport: relay });
    assert.equal(c.gateway.prefix, '/fleet');
    assert.equal(c.gateway.publicOrigin, 'https://ns-example.servicebus.windows.net');
    assert.equal(c.gateway.sse, 'refuse204');
    assert.equal(c.transport.framing, 'fragments');
    assert.equal(c.transport.tokenMode, 'azcli');
    err({ transport: relay, gateway: { sse: 'pass' } }, /refuse204 with the azure-relay transport/);
    err({ transport: relay, gateway: { prefix: '/other' } }, /gateway.prefix must be left out/);
    err({ transport: { ...relay, hybridConnection: 'bad name' } }, /hybridConnection/);
    err({ transport: { ...relay, hybridConnection: '..' } }, /hybridConnection/);
    err({ transport: { ...relay, tenant: 'not-a-guid' } }, /GUID/);
    err({ transport: { ...relay, tokenMode: 'sas' } }, /tokenMode/);
    err({ transport: { ...relay, framing: 'x' } }, /framing/);
    err({ transport: { type: 'azure-relay', hybridConnection: 'h' } }, /namespace is required/);
  });

  test('refusals name the setting', () => {
    err({ supervisor: { url: 'http://10.0.0.5:8787' } }, /supervisor.url must be http:\/\/127.0.0.1/);
    err({ supervisor: { url: 'https://127.0.0.1:8787' } }, /supervisor.url/);
    err({ supervisor: { url: 'http://127.0.0.1:8787/x' } }, /supervisor.url/);
    err({ transport: { type: 'listen', host: '0.0.0.0' } }, /transport.public/);
    err({ transport: { type: 'listen', host: '0.0.0.0', public: true } }, /publicOrigin is required/);
    err({ transport: { type: 'listen', host: '0.0.0.0', public: true }, gateway: { publicOrigin: 'http://fleet.example.test' } }, /cookieSecure/);
    err({ transport: { type: 'nope' } }, /transport.type/);
    err({ transport: { type: 'listen', prot: 1 } }, /unknown setting transport.prot/);
    err({ gateway: { cookiesecure: false } }, /unknown setting gateway.cookiesecure/);
    err({ gateway: { prefix: '/a b' } }, /gateway.prefix/);
    err({ gateway: { prefix: '/a/..' } }, /gateway.prefix/);
    err({ gateway: { issuer: 'has space' } }, /gateway.issuer/);
    err({ gateway: { roleMap: { x: 'root' } } }, /gateway.roleMap/);
    err({ gateway: { publicOrigin: 'https://x.example.test/path' } }, /publicOrigin/);
    err({ gateway: { maxBodyBytes: 10 * 1024 * 1024 } }, /maxBodyBytes/);
    err({ identity: undefined }, /identity/);
    err({ identity: { ...dev, loginToken: 'refresh' } }, /loginToken/);
    err({ identity: { ...dev, scopes: 'profile' } }, /openid/);
    err({ identity: { preset: 'dev', issuer: 'https://idp.example.test' } }, /dev identity preset only accepts a loopback/);
    err({ identity: { preset: 'nope' } }, /unknown identity.preset/);
    err({ identity: { issuer: 'http://idp.example.test', audience: 'a', clientId: 'c' } }, /https/);
    err({ identity: { issuer: 'https://idp.example.test', audience: 'a', clientId: 'c', loginMode: 'dev' } }, /only available with the dev preset/);
    err({ identity: { issuer: 'https://idp.example.test', audience: 'a', clientId: 'c', allowInsecureIssuer: true } }, /only available with the dev preset/);
    err({ identity: { issuer: 'https://idp.example.test', audience: 'a' } }, /clientId is required/);
    err({ identity: { issuer: 'https://idp.example.test', audience: 'a', clientId: 'c', algorithms: ['HS256'] } }, /algorithms/);
    err({ identity: { issuer: 'https://idp.example.test', audience: 'a', clientId: 'c', algorithms: ['none'] } }, /algorithms/);
  });

  test('presets: entra and cognito expand to the documented generic settings; explicit settings win', () => {
    const tenantId = '00000000-0000-0000-0000-0000000000aa';
    const apiAppId = '00000000-0000-0000-0000-0000000000bb';
    const clientId = '00000000-0000-0000-0000-0000000000cc';
    const e = cfg({ identity: { preset: 'entra', tenantId, apiAppId, clientId } }).identity;
    assert.equal(e.issuer, `https://login.microsoftonline.com/${tenantId}/v2.0`);
    assert.equal(e.audience, apiAppId);
    assert.equal(e.audienceClaim, 'aud');
    assert.deepEqual(e.userIdClaim, ['oid']);
    assert.equal(e.rolesClaim, 'roles');
    assert.equal(e.scopes, `openid profile api://${apiAppId}/access_as_user`);
    assert.equal(e.loginToken, 'access');
    assert.equal(e.loginMode, 'oidc');
    assert.equal(e.tenantId, undefined, 'preset parameters are not identity settings');
    assert.throws(() => resolveIdentity({ preset: 'entra', tenantId: 'tenant.example.test', apiAppId, clientId }), /GUID/);

    const c = cfg({ identity: { preset: 'cognito', region: 'eu-west-1', userPoolId: 'eu-west-1_AbCdEf123', clientId: 'abc123client' } }).identity;
    assert.equal(c.issuer, 'https://cognito-idp.eu-west-1.amazonaws.com/eu-west-1_AbCdEf123');
    assert.equal(c.audience, 'abc123client');
    assert.equal(c.audienceClaim, 'client_id');
    assert.equal(c.tokenUse, 'access');
    assert.equal(c.rolesClaim, 'cognito:groups');
    assert.deepEqual(c.userIdClaim, ['sub']);
    assert.deepEqual(c.emailClaim, ['email', 'username']);
    const o = cfg({ identity: { preset: 'cognito', region: 'eu-west-1', userPoolId: 'eu-west-1_AbCdEf123', clientId: 'abc123client', loginToken: 'id', tokenUse: 'id', audienceClaim: 'aud' } }).identity;
    assert.deepEqual([o.loginToken, o.tokenUse, o.audienceClaim], ['id', 'id', 'aud']);
    assert.throws(() => resolveIdentity({ preset: 'cognito', region: 'eu-west-1', userPoolId: 'bad', clientId: 'x' }), /userPoolId/);
  });

  test('environment overrides win over the file and relative key folders resolve against the config file', () => {
    const dir = mkTmp('fleet-gateway-cfg-');
    try {
      const file = writeConfig(dir, { identity: dev, transport: listen, gateway: { keyDir: 'k' } });
      const a = loadConfig({ file, env: {} });
      assert.equal(a.gateway.keyDir, path.join(dir, 'k'));
      const b = loadConfig({ file, env: { FLEET_GATEWAY_LISTEN_PORT: '9999', FLEET_GATEWAY_COOKIE_SECURE: 'false', FLEET_GATEWAY_SUPERVISOR_URL: 'http://127.0.0.1:9000' } });
      assert.equal(b.transport.port, 9999);
      assert.equal(b.gateway.cookieSecure, false);
      assert.equal(b.supervisor.port, 9000);
      assert.deepEqual(b.envApplied.sort(), ['FLEET_GATEWAY_COOKIE_SECURE', 'FLEET_GATEWAY_LISTEN_PORT', 'FLEET_GATEWAY_SUPERVISOR_URL']);
      assert.throws(() => loadConfig({ file, env: { FLEET_GATEWAY_COOKIE_SECURE: 'yes' } }), /true or false/);
      fs.writeFileSync(path.join(dir, 'bad.json'), '{ nope');
      assert.throws(() => loadConfig({ file: path.join(dir, 'bad.json'), env: {} }), /not valid JSON/);
      assert.throws(() => loadConfig({ file: path.join(dir, 'missing.json'), env: {} }), /cannot read the config file/);
    } finally { rmTmp(dir); }
  });

  test('every example config file is valid', () => {
    const exDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'examples');
    const files = fs.readdirSync(exDir).filter((f) => f.endsWith('.json'));
    assert.ok(files.length >= 3, 'an example per provider');
    for (const f of files) {
      const raw = JSON.parse(fs.readFileSync(path.join(exDir, f), 'utf8'));
      assert.equal(typeof raw.$comment, 'string', `${f}: says what it is for`);
      delete raw.$comment;
      // Placeholders are replaced by syntactically valid stand-ins for this check.
      const text = JSON.stringify(raw)
        .replace(/<tenant-id>|<api-app-id>|<spa-app-id>/g, '00000000-0000-0000-0000-000000000001')
        .replace(/<region>/g, 'eu-west-1').replace(/<user-pool-id>/g, 'eu-west-1_Example1').replace(/<app-client-id>/g, 'exampleclient1')
        .replace(/<relay-namespace>/g, 'ns-example').replace(/<hybrid-connection>/g, 'fleet')
        .replace(/<issuer-url>/g, 'https://idp.example.test').replace(/<client-id>/g, 'client-1').replace(/<api-audience>/g, 'api-1')
        .replace(/<gateway-host>/g, 'fleet.example.test');
      assert.ok(!/<[a-z-]+>/.test(text), `${f}: unreplaced placeholder in ${text.match(/<[a-z-]+>/)?.[0]}`);
      assert.doesNotThrow(() => resolveConfig(JSON.parse(text), { base: exDir }), f);
    }
  });

  test('the supervisor command line matches the gateway settings', () => {
    const a = supervisorCommand({ jwksPath: '/opt/gw/keys/jwks.json', issuer: 'fleet-gateway', audience: 'fleet-supervisor', supervisorPort: 8787, serve: 'node ~/.apra-fleet/workflows/fleet-sprint/bin/serve.mjs' });
    assert.equal(a.env, 'FLEET_SUPERVISOR_AUTH=trusted-front FLEET_SUPERVISOR_FRONT_JWKS=/opt/gw/keys/jwks.json FLEET_SUPERVISOR_FRONT_ISSUER=fleet-gateway node ~/.apra-fleet/workflows/fleet-sprint/bin/serve.mjs --beads-dir <project>');
    assert.match(a.flags, /--auth trusted-front --front-jwks "\/opt\/gw\/keys\/jwks.json" --front-issuer "fleet-gateway"$/);
    const b = supervisorCommand({ jwksPath: 'C:\\Program Files\\gw\\jwks.json', issuer: 'gw-1', audience: 'aud-2', supervisorPort: 9000 });
    assert.match(b.env, /FLEET_SUPERVISOR_FRONT_JWKS='C:\\Program Files\\gw\\jwks.json'/);
    assert.match(b.env, /FLEET_SUPERVISOR_FRONT_AUDIENCE=aud-2 .*--port 9000/);
    assert.match(b.flags, /--front-audience "aud-2"/);
  });

  test('the default supervisor command uses the supervisor from the same checkout when it has trusted-front mode', () => {
    const d = defaultSupervisorServe();
    // This package lives in an apra-fleet checkout whose supervisor has the trusted-front auth module.
    assert.match(d.serve, /apra-fleet-se.bin.serve\.mjs/);
    assert.equal(d.note, null);
    const c = supervisorCommand({ jwksPath: '/k/jwks.json', issuer: 'i', audience: 'fleet-supervisor', supervisorPort: 8787 });
    assert.ok(c.env.includes(d.serve), c.env);
    assert.ok(!c.env.includes('~/.apra-fleet'), c.env);
  });

  test('an installed gateway (<install dir>/gateway) uses the installed supervisor next to it', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-gateway-layout-'));
    try {
      const gw = path.join(base, 'gateway');
      const se = path.join(base, 'workflows', 'fleet-sprint');
      fs.mkdirSync(gw, { recursive: true });
      fs.mkdirSync(path.join(se, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(se, 'bin', 'serve.mjs'), '');
      // Without the trusted-front module: the fallback, with a note.
      const before = defaultSupervisorServe(gw);
      assert.match(before.serve, /~\/\.apra-fleet\/workflows\/fleet-sprint\/bin\/serve\.mjs/);
      assert.match(before.note, /0\.4\.7 or newer/);
      fs.mkdirSync(path.join(se, 'src', 'supervisor'), { recursive: true });
      fs.writeFileSync(path.join(se, 'src', 'supervisor', 'auth.mjs'), '');
      const after = defaultSupervisorServe(gw);
      assert.ok(after.serve.includes(path.join(se, 'bin', 'serve.mjs')), after.serve);
      assert.equal(after.note, null);
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
});

describe('generic OpenID Connect verifier', () => {
  const ISS = 'https://idp.example.test/pool-1';
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig' };
  function provider({ issuer = ISS, keys = [jwk] } = {}) {
    const calls = { discovery: 0, jwks: 0 };
    const fetchImpl = async (url) => {
      const reply = (o) => ({ ok: true, status: 200, json: async () => o });
      if (url === `${ISS}/.well-known/openid-configuration`) { calls.discovery++; return reply({ issuer, jwks_uri: `${ISS}/jwks`, authorization_endpoint: `${ISS}/authorize`, token_endpoint: `${ISS}/token` }); }
      if (url === `${ISS}/jwks`) { calls.jwks++; return reply({ keys }); }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    return { fetchImpl, calls };
  }
  const tok = (claims, header = { kid: 'k1' }) => signRs256(privateKey, header, { iss: ISS, iat: nowS(), exp: nowS() + 600, ...claims });

  test('access-token shape with client_id audience, token_use and a group claim (the cognito preset)', async () => {
    const { fetchImpl } = provider();
    const v = createOidcVerifier({ issuer: ISS, audience: 'client-1', audienceClaim: 'client_id', tokenUse: 'access', userIdClaim: 'sub', rolesClaim: 'cognito:groups', nameClaim: ['name', 'username'], emailClaim: ['email', 'username'] }, { fetchImpl });
    const good = tok({ client_id: 'client-1', token_use: 'access', sub: 'user-1', username: 'user1', 'cognito:groups': ['fleet-admin'] });
    const r = await v.verify(good);
    assert.deepEqual(r.user, { id: 'user-1', name: 'user1', email: 'user1', roles: ['fleet-admin'] });
    await assert.rejects(v.verify(tok({ client_id: 'client-1', token_use: 'id', sub: 'u' })), /token_use/);
    await assert.rejects(v.verify(tok({ client_id: 'other', token_use: 'access', sub: 'u' })), /audience/);
    await assert.rejects(v.verify(tok({ aud: 'client-1', token_use: 'access', sub: 'u' })), /audience/, 'aud is not consulted when audienceClaim is client_id');
    await assert.rejects(v.verify(tok({ client_id: 'client-1', token_use: 'access' })), /user id/);
  });

  test('directory-token shape: aud, oid preferred over sub, roles, preferred_username (the entra preset)', async () => {
    const { fetchImpl } = provider();
    const v = createOidcVerifier({ issuer: ISS, audience: 'api-1' }, { fetchImpl });
    const r = await v.verify(tok({ aud: 'api-1', oid: 'oid-1', sub: 'pairwise-sub', name: 'User One', preferred_username: 'one@example.test', roles: ['fleet.viewer'] }));
    assert.deepEqual(r.user, { id: 'oid-1', name: 'User One', email: 'one@example.test', roles: ['fleet.viewer'] });
    const s = await v.verify(tok({ aud: ['other', 'api-1'], sub: 'only-sub', email: 'x@example.test', roles: 'fleet.admin' }));
    assert.deepEqual(s.user, { id: 'only-sub', name: '', email: 'x@example.test', roles: ['fleet.admin'] }, 'sub when no oid; array aud; a single role string');
  });

  test('signature, algorithm, issuer and time checks', async () => {
    const { fetchImpl } = provider();
    const v = createOidcVerifier({ issuer: ISS, audience: 'api-1' }, { fetchImpl });
    const claims = { aud: 'api-1', sub: 's' };
    const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const cases = {
      foreignKey: signRs256(other, { kid: 'k1' }, { iss: ISS, iat: nowS(), exp: nowS() + 600, ...claims }),
      noneAlg: `${b64({ alg: 'none', kid: 'k1' })}.${b64({ iss: ISS, exp: nowS() + 600, ...claims })}.`,
      hs256: (() => { const h = b64({ alg: 'HS256', kid: 'k1' }); const p = b64({ iss: ISS, exp: nowS() + 600, ...claims }); return `${h}.${p}.${crypto.createHmac('sha256', 'x').update(`${h}.${p}`).digest('base64url')}`; })(),
      wrongIssuer: tok({ ...claims, iss: 'https://idp.example.test/other' }),
      expired: tok({ ...claims, iat: nowS() - 7200, exp: nowS() - 120 }),
      notYet: tok({ ...claims, nbf: nowS() + 600 }),
      noExp: signRs256(privateKey, { kid: 'k1' }, { iss: ISS, ...claims }),
      crit: signRs256(privateKey, { kid: 'k1', crit: ['x'] }, { iss: ISS, exp: nowS() + 600, ...claims }),
      unknownKid: tok(claims, { kid: 'k2' }),
      garbage: 'a.b.c',
    };
    for (const [label, t] of Object.entries(cases)) await assert.rejects(v.verify(t), Error, label);
    assert.equal((await v.verify(tok(claims))).user.id, 's');
  });

  test('keys: an unknown kid triggers at most one refetch per cooldown; a rotated key is picked up', async () => {
    const p = provider();
    let t = Date.now();
    const v = createOidcVerifier({ issuer: ISS, audience: 'api-1' }, { fetchImpl: p.fetchImpl, now: () => t });
    await v.verify(tok({ aud: 'api-1', sub: 's' }));
    assert.equal(p.calls.jwks, 1);
    await assert.rejects(v.verify(tok({ aud: 'api-1', sub: 's' }, { kid: 'k2' })));
    await assert.rejects(v.verify(tok({ aud: 'api-1', sub: 's' }, { kid: 'k2' })));
    assert.equal(p.calls.jwks, 1, 'no refetch inside the cooldown');
    t += 31_000;
    await assert.rejects(v.verify(tok({ aud: 'api-1', sub: 's' }, { kid: 'k2' })));
    assert.equal(p.calls.jwks, 2, 'one refetch after the cooldown');
    assert.equal(p.calls.discovery, 1, 'the discovery document is cached');
  });

  test('discovery: issuer mismatch is refused loudly; endpoints are exposed for the sign-in page', async () => {
    const bad = createOidcVerifier({ issuer: ISS, audience: 'a' }, { fetchImpl: provider({ issuer: 'https://idp.example.test/elsewhere' }).fetchImpl });
    await assert.rejects(bad.metadata(), /does not equal identity.issuer/);
    const ok = createOidcVerifier({ issuer: ISS, audience: 'a' }, { fetchImpl: provider().fetchImpl });
    const m = await ok.metadata();
    assert.equal(m.authorizationEndpoint, `${ISS}/authorize`);
    assert.equal(m.tokenEndpoint, `${ISS}/token`);
    assert.throws(() => normalizeOidcConfig({ issuer: ISS }), /audience/);
  });
});

describe('gateway keys and tokens', () => {
  test('keys are created once, reloaded with the same kid, and jwks.json is rewritten if it drifts', () => {
    const dir = mkTmp('fleet-gateway-keys-');
    try {
      assert.throws(() => loadOrCreateKeys(path.join(dir, 'k'), { create: false }), /fleet-gateway keys/);
      const a = loadOrCreateKeys(path.join(dir, 'k'));
      assert.equal(a.created, true);
      const b = loadOrCreateKeys(path.join(dir, 'k'));
      assert.equal(b.created, false);
      assert.equal(b.kid, a.kid);
      fs.writeFileSync(b.jwksPath, '{"keys":[]}');
      const c = loadOrCreateKeys(path.join(dir, 'k'));
      assert.equal(JSON.parse(fs.readFileSync(c.jwksPath, 'utf8')).keys[0].kid, a.kid);
      fs.writeFileSync(c.keyPath, crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }));
      assert.throws(() => loadOrCreateKeys(path.join(dir, 'k')), /EC P-256/);
    } finally { rmTmp(dir); }
  });

  test('assertion claims follow the supervisor contract; sessions verify only with the right issuer and key', async () => {
    const dir = mkTmp('fleet-gateway-keys-');
    try {
      const keys = loadOrCreateKeys(dir);
      const a = signAssertion(keys, { issuer: 'gw', audience: 'fleet-supervisor', user: { id: 'u1', name: 'User', email: '' }, roles: ['viewer'] });
      const [h, p, s] = a.split('.');
      const header = JSON.parse(Buffer.from(h, 'base64url').toString());
      const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
      assert.deepEqual(header, { kid: keys.kid, typ: 'JWT', alg: 'ES256' });
      assert.deepEqual(Object.keys(claims).sort(), ['aud', 'exp', 'iat', 'iss', 'jti', 'name', 'roles', 'sub']);
      assert.equal(claims.exp - claims.iat, 60);
      assert.equal(Buffer.from(s, 'base64url').length, 64, 'raw 64-byte ES256 signature');
      assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: keys.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')));
      assert.throws(() => signAssertion(keys, { issuer: 'gw', audience: 'x', user: { id: '' }, roles: [] }), /user id/);

      const { token, exp } = signSession(keys, { issuer: 'gw', user: { id: 'u1', name: 'User', email: 'u@example.test' }, roles: ['operator'], userTokenExp: nowS() + 100 });
      assert.ok(exp <= nowS() + 100);
      const v = await verifySession(keys, token, { issuer: 'gw' });
      assert.deepEqual(v.user, { id: 'u1', name: 'User', email: 'u@example.test' });
      assert.deepEqual(v.roles, ['operator']);
      await assert.rejects(verifySession(keys, token, { issuer: 'other' }));
      await assert.rejects(verifySession(keys, a, { issuer: 'gw' }), /audience/, 'an assertion is never a session');
      assert.equal(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).aud, SESSION_AUDIENCE);
      assert.throws(() => signSession(keys, { issuer: 'gw', user: { id: 'u' }, roles: [], userTokenExp: nowS() - 1 }), /expired/);
    } finally { rmTmp(dir); }
  });
});

describe('front units', () => {
  test('local-only detection: case, encoding, double encoding, slashes, backslashes', () => {
    for (const p of ['/api/dolt-push-mutex', '/API/DOLT-PUSH-MUTEX/x', '/api/dolt%2Dpush-mutex', '/api/dolt%252Dpush-mutex', '//api//child-id-allocator',
      '/api\\child-id-allocator', '/api/%63hild-id-allocator/x', '/api/%zz']) {
      assert.equal(isLocalOnly(p), true, p);
    }
    for (const p of ['/api/sprints', '/', '/api/dolt', '/sprints/1/live']) assert.equal(isLocalOnly(p), false, p);
  });

  test('prefixes the supervisor would ignore are refused; the root prefix is allowed', () => {
    assert.equal(isValidPrefix(''), true);
    assert.equal(isValidPrefix('/fleet/a'), true);
    for (const prefix of ['/bad name', '/..', '/a/.', 'nolead', '/', '/a/', `/${'a'.repeat(600)}`]) {
      assert.equal(isValidPrefix(prefix), false, prefix);
      assert.throws(() => createFront({ prefix, upstreamUrl: 'http://127.0.0.1:1', publicOrigin: 'https://x.example.test' }), /prefix/, prefix);
    }
  });

  test('a gateway that cannot sign answers 503 and never forwards the request', async (t) => {
    let contacted = 0;
    const upstream = http.createServer((_q, s) => { contacted++; s.end('reached'); });
    closeAfter(t, upstream);
    const port = await listen(upstream);
    const badKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey; // wrong key type for ES256
    const logs = [];
    const front = createFront({
      keys: { kid: 'k', privateKey: badKey, publicKey: null },
      verifyToken: async () => ({ user: { id: 'oid-alice', name: 'Alice', email: 'a@example.test', roles: ['fleet.admin'] }, exp: nowS() + 600 }),
      loginConfig: async () => ({}),
      issuer: 'gw', audience: 'fleet-supervisor', roleMap: parseRoleMap(undefined), upstreamUrl: `http://127.0.0.1:${port}`, prefix: '/hc1',
      publicOrigin: 'https://ns.example.test', log: (m) => logs.push(m),
    });
    const { res, out, finished } = fakeResponse();
    await Promise.all([front.handle({ method: 'GET', headers: { authorization: 'Bearer x' }, body: Buffer.alloc(0) }, res, '/state'), finished]);
    await sleep(100); // time for a wrongly forwarded request to arrive
    assert.equal(out.status, 503);
    assert.deepEqual(JSON.parse(out.body), { error: 'gateway_unavailable' });
    assert.equal(contacted, 0);
    assert.match(logs.join('\n'), /could not sign the identity assertion/);
    assert.equal(front.inflight, 0, 'the in-flight slot is released');
    assert.equal(front.rewriteLocation('/x'), '/hc1/x');
    assert.equal(front.rewriteLocation('/hc1/x'), '/hc1/x');
    assert.equal(front.rewriteLocation('/hc1?x'), '/hc1?x');
    assert.equal(front.rewriteLocation('//other/x'), '//other/x');
    assert.equal(front.rewriteLocation('https://other.example.test/x'), 'https://other.example.test/x');
  });

  test('a supervisor that would not enforce roles is never forwarded to (503 supervisor_not_trusted_front)', async (t) => {
    let contacted = 0;
    const upstream = http.createServer((_q, s) => { contacted++; s.end('reached'); });
    closeAfter(t, upstream);
    const port = await listen(upstream);
    const keys = loadOrCreateKeys(path.join(mkTmp('gw-guard-'), 'keys'));
    const mk = (upstreamGuard) => createFront({
      keys, upstreamGuard,
      verifyToken: async () => ({ user: { id: 'oid-v', name: 'V', email: 'v@example.test', roles: ['fleet.viewer'] }, exp: nowS() + 600 }),
      loginConfig: async () => ({}), issuer: 'gw', audience: 'fleet-supervisor', roleMap: parseRoleMap(undefined),
      upstreamUrl: `http://127.0.0.1:${port}`, prefix: '/hc1', publicOrigin: 'https://ns.example.test',
    });
    const call = async (front, headers) => {
      const { res, out, finished } = fakeResponse();
      await Promise.all([front.handle({ method: 'GET', headers: { authorization: 'Bearer x', ...headers }, body: Buffer.alloc(0) }, res, '/state'), finished]);
      return out;
    };
    const refuse = async () => ({ status: 503, body: { error: 'supervisor_not_trusted_front', reason: 'auth mode "none"' } });
    const api = await call(mk(refuse), {});
    assert.equal(api.status, 503);
    assert.equal(JSON.parse(api.body).error, 'supervisor_not_trusted_front');
    const page = await call(mk(refuse), { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', accept: 'text/html' });
    assert.equal(page.status, 503);
    assert.match(page.body, /not running in trusted-front mode/);
    assert.equal(contacted, 0, 'the supervisor is never contacted');
    const ok = await call(mk(async () => null), {});
    assert.equal(ok.status, 200);
    assert.equal(contacted, 1);
  });

  test('the supervisor mode guard reads GET /api/whoami, caches it briefly, and fails closed on a wrong mode', async () => {
    let mode = 'trusted-front';
    let status = 200;
    let calls = 0;
    const fetchImpl = async (url) => {
      calls++;
      assert.equal(url, 'http://127.0.0.1:8787/api/whoami');
      if (status === 'down') throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
      return { status, json: async () => ({ mode }) };
    };
    let t = 0;
    const logs = [];
    const g = createSupervisorModeGuard({ url: 'http://127.0.0.1:8787/', fetchImpl, now: () => t, ttlMs: 1000, log: (m) => logs.push(m) });
    assert.equal(await g.check(), null);
    assert.equal(await g.check(), null);
    assert.equal(calls, 1, 'cached within the TTL');
    mode = 'none'; t = 1500;
    assert.deepEqual(await g.check(), { status: 503, body: { error: 'supervisor_not_trusted_front', reason: 'auth mode "none"' } });
    assert.match(logs.join('\n'), /WARNING: .*auth mode "none".*refused \(503\)/);
    status = 404; t = 3000;
    assert.equal((await g.check()).body.reason, 'no /api/whoami (older than trusted-front mode)');
    status = 'down'; t = 4500;
    assert.equal(await g.check(), null, 'an unreachable supervisor is left to the forwarded request (503 supervisor_unreachable)');
    status = 200; mode = 'trusted-front';
    assert.equal(await g.check(), null);
    assert.equal(calls, 5, 'an unreachable result is not cached');
    // A timeout (a busy supervisor would still receive the forwarded request) is refused, not ignored.
    const slow = createSupervisorModeGuard({ url: 'http://127.0.0.1:8787', fetchImpl: async () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); } });
    assert.equal((await slow.check()).body.reason, 'its auth mode could not be read (timeout)');
  });

  test('the in-flight cap answers 503 overloaded', async () => {
    const front = createFront({
      keys: {}, verifyToken: async () => { throw new Error('x'); }, loginConfig: async () => ({}), issuer: 'gw', audience: 'a',
      roleMap: parseRoleMap(undefined), upstreamUrl: 'http://127.0.0.1:1', prefix: '', publicOrigin: 'https://x.example.test', maxInflight: 0,
    });
    const res = new EventEmitter();
    let status = 0;
    res.writeHead = (s) => { status = s; };
    res.end = () => {};
    await front.handle({ method: 'GET', headers: {}, body: Buffer.alloc(0) }, res, '/');
    assert.equal(status, 503);
  });
});
