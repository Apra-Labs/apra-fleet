// Units of the Google sign-in work: the google preset, role assignments (parsing, validation,
// matching), the client secret (sources, permissions, never in messages), config validation, the
// code exchange module, and the CLI refusing to start without a secret. Offline; placeholders only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveConfig, ConfigError } from '../src/config.mjs';
import { parseRoleAssignments, assignRoles, isEmailAddress, isDomainName } from '../src/roles.mjs';
import { build as buildGoogle, isGoogleClientId } from '../src/identity/presets/google.mjs';
import { clientSecretSource, readClientSecret, scrubSecret, CLIENT_SECRET_ENV } from '../src/client-secret.mjs';
import { createCodeExchange, checkedTokenEndpoint } from '../src/identity/code-exchange.mjs';
import { createOidcVerifier } from '../src/identity/oidc.mjs';
import { TEST_GOOGLE_CLIENT_ID as CID, TEST_GOOGLE_CLIENT_SECRET as SECRET, startFakeOidc } from './helpers/fake-oidc.mjs';
import { mkTmp, rmTmp, runCli, writeConfig } from './helpers/common.mjs';

const listen = { type: 'listen' };
const google = (o = {}) => ({ preset: 'google', clientId: CID, roleAssignments: { admin: ['a@example.com'] }, ...o });
const envWithSecret = { [CLIENT_SECRET_ENV]: SECRET };
const cfg = (identity, { env = envWithSecret, gateway, base = process.cwd() } = {}) => resolveConfig({ identity, transport: listen, ...(gateway ? { gateway } : {}) }, { base, env });
const err = (identity, re, o) => assert.throws(() => cfg(identity, o), (e) => e instanceof ConfigError && re.test(e.message), String(re));

describe('google preset', () => {
  test('expands to the Google issuer, ID token, server exchange, verified email and role assignments', () => {
    const p = buildGoogle({ clientId: CID });
    assert.equal(p.issuer, 'https://accounts.google.com');
    assert.deepEqual(p.issuerAliases, ['accounts.google.com']);
    assert.equal(p.audience, CID);
    assert.deepEqual(p.userIdClaim, ['sub']);
    assert.deepEqual(p.emailClaim, ['email']);
    assert.equal(p.loginToken, 'id');
    assert.equal(p.loginExchange, 'server');
    assert.equal(p.requireEmailVerified, true);
    assert.equal(p.roleSource, 'assignments');
    assert.equal(p.scopes, 'openid email profile');
  });
  test('client id shape', () => {
    assert.ok(isGoogleClientId(CID));
    for (const bad of ['', 'abc', '123.apps.googleusercontent.com.evil', 'UPPER-x.apps.googleusercontent.com', 'a b.apps.googleusercontent.com']) assert.ok(!isGoogleClientId(bad), bad);
    err(google({ clientId: 'not-a-google-id' }), /identity.clientId must be the Google OAuth client id/);
  });
});

describe('role assignments', () => {
  test('addresses and domains', () => {
    for (const ok of ['a@example.com', 'first.last+tag@sub.example.com', 'x_y@example-1.example.test']) assert.ok(isEmailAddress(ok), ok);
    for (const bad of ['', 'a', '@example.com', 'a@', 'a@b', 'a@@example.com', 'a b@example.com', 'a@exa mple.com', 'a@-example.com', 'a@example..com', 'a@EXAMPLE.COM']) assert.ok(!isEmailAddress(bad), bad);
    assert.ok(isDomainName('example.com'));
    for (const bad of ['Example.com', 'example', '.example.com', 'example.com.', 'exa_mple.com']) assert.ok(!isDomainName(bad), bad);
  });

  test('matching: case-insensitive email, domain default by verified hd, cumulative, nothing -> []', () => {
    const a = parseRoleAssignments({ admin: ['Ada@Example.com'], operator: ['otto@example.com'], viewer: ['vera@example.org'] }, { 'example.com': 'viewer' });
    assert.deepEqual(assignRoles({ email: 'ADA@example.COM', hostedDomain: 'example.com' }, a), ['viewer', 'admin']);
    assert.deepEqual(assignRoles({ email: 'otto@example.com' }, a), ['operator']);
    assert.deepEqual(assignRoles({ email: 'vera@example.org' }, a), ['viewer']);
    assert.deepEqual(assignRoles({ email: 'someone@example.com', hostedDomain: 'Example.com' }, a), ['viewer']);
    assert.deepEqual(assignRoles({ email: 'someone@example.com' }, a), [], 'an address in the domain without the verified hd claim gets nothing');
    assert.deepEqual(assignRoles({ email: 'x@example.net' }, a), []);
    assert.deepEqual(assignRoles({ email: '' }, a), []);
    assert.deepEqual(assignRoles({ email: 'constructor' }, a), []);
  });

  test('loud validation', () => {
    const t = (ra, dr, re, o) => assert.throws(() => parseRoleAssignments(ra, dr, o), re);
    t({ owner: ['a@example.com'] }, undefined, /unknown role "owner"/);
    t({ admin: 'a@example.com' }, undefined, /must be a list/);
    t({ admin: ['not-an-email'] }, undefined, /"not-an-email" is not an email address/);
    t({ admin: [42] }, undefined, /every entry must be an email address/);
    t({ admin: ['a@example.com', 'A@example.com'] }, undefined, /listed twice/);
    t({ admin: ['a@example.com'], viewer: ['a@EXAMPLE.com'] }, undefined, /listed under both admin and viewer/);
    t({ admin: ['group:team@example.com'] }, undefined, /"group:" entries \(such as groups\) are not supported yet/);
    t({}, undefined, /nobody could sign in/);
    t(undefined, undefined, /nobody could sign in/);
    t([], undefined, /must be a JSON object/);
    t(undefined, { 'Example.com': 'viewer' }, /not a lower-case domain name/);
    t(undefined, { 'example.com': 'owner' }, /must be one of viewer, operator, admin/);
    t(undefined, { 'example.org': 'viewer' }, /can never match: identity.hostedDomain admits only accounts of example.com/, { hostedDomain: 'example.com' });
    assert.doesNotThrow(() => parseRoleAssignments(undefined, { 'example.com': 'viewer' }));
  });
});

describe('config validation (google)', () => {
  test('a valid google config resolves with assignments and a secret SOURCE (never the value)', () => {
    const c = cfg(google({ hostedDomain: 'example.com', domainRoles: { 'example.com': 'viewer' } }));
    assert.equal(c.identity.preset, 'google');
    assert.equal(c.identity.loginExchange, 'server');
    assert.equal(c.identity.roleSource, 'assignments');
    assert.equal(c.identity.hostedDomain, 'example.com');
    assert.deepEqual(c.identity.clientSecretSource, { kind: 'env', name: CLIENT_SECRET_ENV });
    assert.ok(!JSON.stringify(c).includes(SECRET));
    assert.deepEqual([...c.identity.assignments.emails], [['a@example.com', 'admin']]);
  });

  test('errors name the setting', () => {
    err(google({ roleAssignments: { admin: ['bad'] } }), /identity.roleAssignments.admin: "bad" is not an email address/);
    err(google({ roleAssignments: undefined }), /nobody could sign in/);
    err(google({ hostedDomain: 'Example.COM' }), /identity.hostedDomain must be a lower-case domain name/);
    err(google({ hostedDomain: 'example.com', domainRoles: { 'example.org': 'viewer' } }), /can never match/);
    err(google(), /gateway.roleMap has no effect with the google preset/, { gateway: { roleMap: { x: 'admin' } } });
    err(google({ clientSecretFile: '' }), /identity.clientSecretFile must be a file name/);
    err(google({ loginToken: 'access' }), /identity.loginToken cannot be set with the google preset/);
  });

  test('the settings the google preset fixes cannot be overridden by the config file', () => {
    const pinned = { issuer: 'https://idp.example.test', discoveryUrl: 'https://idp.example.test/.well-known/openid-configuration',
      jwksUrl: 'https://idp.example.test/jwks', audience: 'other', audienceClaim: 'azp', tokenUse: 'id', userIdClaim: 'email',
      emailClaim: 'preferred_username', rolesClaim: 'groups', algorithms: ['HS256'] };
    for (const [k, v] of Object.entries(pinned)) err(google({ [k]: v }), new RegExp(`identity.${k} cannot be set with the google preset`));
  });

  test('google-only settings are refused with other presets (Entra unchanged)', () => {
    const entra = { preset: 'entra', tenantId: '00000000-0000-0000-0000-00000000000a', apiAppId: '00000000-0000-0000-0000-00000000000b', clientId: '00000000-0000-0000-0000-00000000000c' };
    for (const k of ['hostedDomain', 'roleAssignments', 'domainRoles', 'clientSecretFile']) {
      const v = { hostedDomain: 'example.com', roleAssignments: { admin: ['a@example.com'] }, domainRoles: { 'example.com': 'viewer' }, clientSecretFile: 'client-secret' }[k];
      err({ ...entra, [k]: v }, new RegExp(`identity.${k} is only available with the google preset`));
    }
    for (const k of ['loginExchange', 'roleSource', 'requireEmailVerified', 'issuerAliases']) err({ ...entra, [k]: 'x' }, new RegExp(`unknown setting identity.${k}`));
    // Entra with no secret in the environment at all still resolves (nothing secret is needed).
    assert.doesNotThrow(() => cfg(entra, { env: {} }));
  });

  test('the secret: environment first, else the file next to the config; missing or unprotected stops the start', () => {
    const tmp = mkTmp('fleet-gateway-secret-');
    try {
      const file = path.join(tmp, 'client-secret');
      err(google(), /needs an OAuth client secret and there is none: write the OAuth client secret .* to .*client-secret .*FLEET_GATEWAY_CLIENT_SECRET/s, { env: {}, base: tmp });
      fs.writeFileSync(file, `${SECRET}\n`, { mode: 0o600 });
      fs.chmodSync(file, 0o600);
      const c = cfg(google(), { env: {}, base: tmp });
      assert.deepEqual(c.identity.clientSecretSource, { kind: 'file', path: file });
      assert.equal(readClientSecret(c.identity.clientSecretSource), SECRET, 'trailing newline trimmed');
      // An explicit file name, relative to the config folder.
      fs.writeFileSync(path.join(tmp, 'other-secret'), SECRET, { mode: 0o600 });
      fs.chmodSync(path.join(tmp, 'other-secret'), 0o600);
      assert.equal(cfg(google({ clientSecretFile: 'other-secret' }), { env: {}, base: tmp }).identity.clientSecretSource.path, path.join(tmp, 'other-secret'));
      // The environment wins over the file.
      assert.equal(cfg(google(), { env: envWithSecret, base: tmp }).identity.clientSecretSource.kind, 'env');
      // Malformed content: refused, and the message never contains the content.
      fs.writeFileSync(file, 'two words-in-the-file-0001\n', { mode: 0o600 });
      fs.chmodSync(file, 0o600);
      assert.throws(() => cfg(google(), { env: {}, base: tmp }), (e) => /must hold only the client secret/.test(e.message) && !e.message.includes('words-in-the-file-0001'));
      assert.throws(() => cfg(google(), { env: { [CLIENT_SECRET_ENV]: 'has space-0002' }, base: tmp }), (e) => /must hold only the client secret/.test(e.message) && !e.message.includes('space-0002'));
      // POSIX: a secret file other accounts can read is refused (like ssh with a private key).
      fs.writeFileSync(file, SECRET, { mode: 0o644 });
      fs.chmodSync(file, 0o644);
      assert.throws(() => readClientSecret({ kind: 'file', path: file }, { platform: 'linux' }), (e) => /can be read by other accounts \(mode [0-7]+\): run chmod 600/.test(e.message) && !e.message.includes(SECRET));
      assert.equal(readClientSecret({ kind: 'file', path: file }, { platform: 'win32' }), SECRET, 'Windows: the folder ACL decides');
      fs.rmSync(file);
      fs.mkdirSync(file);
      assert.throws(() => readClientSecret({ kind: 'file', path: file }), /not a regular file/);
    } finally { rmTmp(tmp); }
  });

  test('scrubbing and sources', () => {
    assert.equal(scrubSecret(`a ${SECRET} b ${SECRET}`, SECRET), 'a [redacted] b [redacted]');
    assert.equal(scrubSecret('nothing', ''), 'nothing');
    assert.deepEqual(clientSecretSource({ base: '/x', env: { [CLIENT_SECRET_ENV]: '  ' } }), { kind: 'file', path: path.resolve('/x', 'client-secret') });
  });
});

describe('code exchange module', () => {
  test('the token endpoint must be https (http only for an allowed test issuer), without credentials', () => {
    assert.equal(checkedTokenEndpoint('https://oauth2.googleapis.com/token').href, 'https://oauth2.googleapis.com/token');
    assert.throws(() => checkedTokenEndpoint('http://oauth2.googleapis.com/token'), /not https/);
    assert.equal(checkedTokenEndpoint('http://127.0.0.1:1/token', { allowInsecure: true }).protocol, 'http:');
    assert.throws(() => checkedTokenEndpoint('https://u:p@oauth2.googleapis.com/token'), /credentials/);
    assert.throws(() => checkedTokenEndpoint('not a url'), /no usable token_endpoint/);
  });

  test('provider error descriptions are logged scrubbed, never returned; the secret goes only to the token endpoint', async () => {
    const fake = await startFakeOidc({ mode: 'google' });
    try {
      const verifier = createOidcVerifier(buildGoogle({ clientId: CID }), { fetchImpl: fake.fetch });
      const logs = [];
      // A provider that echoes the request in its error description.
      const echoing = async (url, init) => (url.includes('/token')
        ? new Response(JSON.stringify({ error: 'invalid_client', error_description: `bad: ${init.body}` }), { status: 401 })
        : fake.fetch(url, init));
      const ex = createCodeExchange({ verifier, clientId: CID, clientSecret: SECRET, fetchImpl: echoing, log: (m) => logs.push(m) });
      await assert.rejects(ex.exchange({ code: 'c', codeVerifier: 'v'.repeat(43), nonce: 'n'.repeat(16), redirectUri: 'https://fleet.example.com/_gateway/login' }),
        (e) => e.code === 'invalid_client' && !e.message.includes(SECRET));
      assert.ok(logs.join('\n').includes('[redacted]'));
      assert.ok(!logs.join('\n').includes(SECRET));
      assert.throws(() => createCodeExchange({ verifier, clientId: CID, clientSecret: '' }), /needs the client secret/);
    } finally { await fake.close(); }
  });
});

describe('CLI: the google preset does not start without its secret', () => {
  test('keys/run refuse, naming where the secret goes; with the secret the config is accepted', async () => {
    const tmp = mkTmp('fleet-gateway-google-cli-');
    try {
      const file = writeConfig(tmp, {
        supervisor: { url: 'http://127.0.0.1:1' },
        identity: { preset: 'google', clientId: CID, roleAssignments: { admin: ['a@example.com'] } },
        transport: { type: 'listen', port: 0 },
      });
      const noSecretEnv = { [CLIENT_SECRET_ENV]: '' };
      for (const cmd of ['run', 'keys', 'check']) {
        const r = await runCli([cmd, '--config', file], { env: noSecretEnv });
        assert.equal(r.code, 1, `${cmd}: ${r.out}`);
        assert.match(r.out, /needs an OAuth client secret and there is none/);
        assert.ok(r.out.includes(path.join(tmp, 'client-secret')), 'names the file');
        assert.match(r.out, /FLEET_GATEWAY_CLIENT_SECRET/);
      }
      const ok = await runCli(['keys', '--config', file], { env: envWithSecret });
      assert.equal(ok.code, 0, ok.out);
      assert.ok(!ok.out.includes(SECRET));
    } finally { rmTmp(tmp); }
  });
});
