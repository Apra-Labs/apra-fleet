// Gateway configuration: one JSON file plus a few environment overrides. Every setting is
// validated up front and a bad value stops the gateway with a message naming the setting
// (explicit configuration, loud failure). See README.md, "Configuration reference".
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRoleMap, parseRoleAssignments, isDomainName } from './roles.mjs';
import { clientSecretSource, readClientSecret } from './client-secret.mjs';
import { resolveIdentity } from './identity/presets/index.mjs';
import { normalizeOidcConfig } from './identity/oidc.mjs';
import { isValidPrefix } from './front.mjs';
import { isLoopbackHost } from './transports/listen.mjs';

export const DEFAULT_SUPERVISOR_URL = 'http://127.0.0.1:8787';
export const DEFAULT_ISSUER = 'fleet-gateway';
export const DEFAULT_AUDIENCE = 'fleet-supervisor';
export const DEFAULT_LISTEN_PORT = 8790;

const SECTIONS = {
  root: new Set(['supervisor', 'gateway', 'identity', 'transport', '$comment']),
  supervisor: new Set(['url']),
  gateway: new Set(['issuer', 'audience', 'keyDir', 'publicOrigin', 'prefix', 'cookieSecure', 'roleMap', 'sse', 'maxBodyBytes', 'maxInflight']),
  identity: new Set(['preset', 'tenantId', 'apiAppId', 'scope', 'region', 'userPoolId', 'issuer', 'jwksUrl', 'discoveryUrl', 'audience',
    'audienceClaim', 'tokenUse', 'userIdClaim', 'rolesClaim', 'nameClaim', 'emailClaim', 'algorithms', 'clockSkewSeconds', 'clientId',
    'scopes', 'loginToken', 'prompt', 'allowInsecureIssuer', 'loginMode', 'devUsers',
    'hostedDomain', 'roleAssignments', 'domainRoles', 'clientSecretFile']),
  listen: new Set(['type', 'host', 'port', 'public', 'tls']),
  'azure-relay': new Set(['type', 'namespace', 'hybridConnection', 'tokenMode', 'tenant', 'framing', 'urlOverride']),
};

/** Environment variables that override config file settings (names and targets). */
export const ENV_OVERRIDES = Object.freeze({
  FLEET_GATEWAY_SUPERVISOR_URL: 'supervisor.url',
  FLEET_GATEWAY_KEY_DIR: 'gateway.keyDir',
  FLEET_GATEWAY_PUBLIC_ORIGIN: 'gateway.publicOrigin',
  FLEET_GATEWAY_ISSUER: 'gateway.issuer',
  FLEET_GATEWAY_COOKIE_SECURE: 'gateway.cookieSecure',
  FLEET_GATEWAY_LISTEN_HOST: 'transport.host',
  FLEET_GATEWAY_LISTEN_PORT: 'transport.port',
  FLEET_GATEWAY_RELAY_TENANT: 'transport.tenant',
  FLEET_GATEWAY_RELAY_URL_OVERRIDE: 'transport.urlOverride',
});

export class ConfigError extends Error {
  constructor(message) { super(message); this.name = 'ConfigError'; }
}
const fail = (m) => { throw new ConfigError(m); };

function checkKeys(obj, allowed, where) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) fail(`${where} must be a JSON object`);
  for (const k of Object.keys(obj)) if (!allowed.has(k)) fail(`unknown setting ${where}.${k} (allowed: ${[...allowed].join(', ')})`);
}

const isLoopbackUrlHost = (h) => isLoopbackHost(h.replace(/^\[|\]$/g, ''));

/** Reads and parses the config file. */
export function readConfigFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { fail(`cannot read the config file ${file}: ${e.code || e.message}`); }
  try { return JSON.parse(text); } catch (e) { fail(`the config file ${file} is not valid JSON: ${e.message}`); }
}

function applyEnv(raw, env, cwd) {
  const out = structuredClone(raw);
  const applied = [];
  for (const [name, target] of Object.entries(ENV_OVERRIDES)) {
    const v = env[name];
    if (typeof v !== 'string' || v.trim() === '') continue;
    const [section, key] = target.split('.');
    out[section] = out[section] && typeof out[section] === 'object' ? out[section] : {};
    let value = v.trim();
    if (key === 'keyDir') value = path.resolve(cwd, value);
    if (key === 'port') { value = Number(value); if (!Number.isInteger(value)) fail(`${name} must be a port number`); }
    if (key === 'cookieSecure') { if (value !== 'true' && value !== 'false') fail(`${name} must be true or false`); value = value === 'true'; }
    out[section][key] = value;
    applied.push(name);
  }
  return { raw: out, applied };
}

/**
 * Loads, merges and validates the configuration.
 * @param {{ file: string, env?: NodeJS.ProcessEnv, cwd?: string, overrides?: { public?: boolean } }} o
 */
export function loadConfig({ file, env = process.env, cwd = process.cwd(), overrides = {} }) {
  const abs = path.resolve(cwd, file);
  const base = path.dirname(abs);
  const { raw, applied } = applyEnv(readConfigFile(abs), env, cwd);
  return resolveConfig(raw, { base, file: abs, envApplied: applied, overrides, env });
}

// Identity settings that only presets with explicit role assignments (google) understand.
const ASSIGNMENT_SETTINGS = Object.freeze(['hostedDomain', 'roleAssignments', 'domainRoles', 'clientSecretFile']);

/**
 * Validates a parsed config object. `base` resolves relative paths. `env` is consulted only for
 * the client secret of presets that need one (it is checked, never kept). Exported for tests.
 */
export function resolveConfig(raw, { base, file = '(inline)', envApplied = [], overrides = {}, env = process.env }) {
  checkKeys(raw, SECTIONS.root, 'config');
  const sup = raw.supervisor ?? {};
  checkKeys(sup, SECTIONS.supervisor, 'supervisor');
  const gw = raw.gateway ?? {};
  checkKeys(gw, SECTIONS.gateway, 'gateway');
  const tr = raw.transport;
  if (!tr || typeof tr !== 'object') fail('the config file needs a "transport" section with "type": "listen" or "azure-relay"');
  if (tr.type !== 'listen' && tr.type !== 'azure-relay') fail('transport.type must be listen or azure-relay');
  checkKeys(tr, SECTIONS[tr.type], 'transport');
  if (raw.identity === undefined) fail('the config file needs an "identity" section');
  checkKeys(raw.identity, SECTIONS.identity, 'identity');

  // ---- supervisor
  const supervisorUrl = sup.url ?? DEFAULT_SUPERVISOR_URL;
  let su;
  try { su = new URL(supervisorUrl); } catch { fail('supervisor.url is not a URL'); }
  if (su.protocol !== 'http:' || !isLoopbackUrlHost(su.hostname) || su.pathname !== '/' || su.search || su.username) {
    fail(`supervisor.url must be http://127.0.0.1:<port> (or localhost / [::1]): the supervisor accepts the gateway only over loopback; got ${supervisorUrl}`);
  }
  const supervisorPort = Number(su.port || 80);

  // ---- gateway
  const issuer = gw.issuer ?? DEFAULT_ISSUER;
  if (typeof issuer !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(issuer)) fail('gateway.issuer must be a non-empty string without spaces');
  const audience = gw.audience ?? DEFAULT_AUDIENCE;
  if (typeof audience !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(audience)) fail('gateway.audience must be a non-empty string without spaces');
  const keyDir = path.resolve(base, gw.keyDir ?? 'keys');
  const cookieSecure = gw.cookieSecure ?? true;
  if (typeof cookieSecure !== 'boolean') fail('gateway.cookieSecure must be true or false');
  let roleMap;
  try { roleMap = parseRoleMap(gw.roleMap); } catch (e) { fail(`gateway.${e.message}`); }
  const maxBodyBytes = gw.maxBodyBytes ?? 5 * 1024 * 1024;
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1024 || maxBodyBytes > 5 * 1024 * 1024) fail('gateway.maxBodyBytes must be an integer between 1024 and 5242880');
  const maxInflight = gw.maxInflight ?? 64;
  if (!Number.isInteger(maxInflight) || maxInflight < 1 || maxInflight > 4096) fail('gateway.maxInflight must be an integer between 1 and 4096');

  // ---- transport
  let transport;
  let prefix;
  let publicOrigin = gw.publicOrigin;
  let sse = gw.sse;
  if (tr.type === 'listen') {
    const host = tr.host ?? '127.0.0.1';
    if (typeof host !== 'string' || host === '') fail('transport.host must be an address');
    const port = tr.port ?? DEFAULT_LISTEN_PORT;
    if (!Number.isInteger(port) || port < 0 || port > 65535) fail('transport.port must be a TCP port number');
    const isPublic = overrides.public === true || tr.public === true;
    if (tr.public !== undefined && typeof tr.public !== 'boolean') fail('transport.public must be true or false');
    if (!isLoopbackHost(host) && !isPublic) fail(`transport.host ${host} is not a loopback address: set transport.public to true (CLI: --public) to accept connections from the network`);
    let tls = null;
    if (tr.tls !== undefined) {
      if (!tr.tls || typeof tr.tls.cert !== 'string' || typeof tr.tls.key !== 'string') fail('transport.tls must be { "cert": "<file>", "key": "<file>" }');
      tls = { cert: path.resolve(base, tr.tls.cert), key: path.resolve(base, tr.tls.key) };
      for (const f of [tls.cert, tls.key]) if (!fs.existsSync(f)) fail(`transport.tls file not found: ${f}`);
    }
    prefix = gw.prefix ?? '';
    if (!isValidPrefix(prefix)) fail('gateway.prefix must be empty or a path such as /fleet (letters, digits and . _ ~ - per segment, no . or .. segment)');
    if (publicOrigin === undefined) {
      if (!isLoopbackHost(host)) fail('gateway.publicOrigin is required when listening on a network address: the browser-facing origin, for example https://fleet.example.com');
      publicOrigin = `${tls ? 'https' : 'http'}://${host === '::1' ? '[::1]' : host}:${port}`;
    }
    sse = sse ?? 'pass';
    transport = { type: 'listen', host, port, public: isPublic, tls };
  } else {
    const hybridConnection = tr.hybridConnection;
    if (typeof hybridConnection !== 'string' || !/^[A-Za-z0-9._~-]+$/.test(hybridConnection) || hybridConnection === '.' || hybridConnection === '..') {
      fail('transport.hybridConnection is required: letters, digits and . _ ~ - (it becomes the published prefix /<name>)');
    }
    if (tr.urlOverride === undefined && (typeof tr.namespace !== 'string' || !/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(tr.namespace))) {
      fail('transport.namespace is required: the relay host, for example <name>.servicebus.windows.net');
    }
    if (tr.urlOverride !== undefined && (typeof tr.urlOverride !== 'string' || !/^wss?:\/\//.test(tr.urlOverride))) fail('transport.urlOverride must be a ws(s):// URL (tests only)');
    const tokenMode = tr.tokenMode ?? 'azcli';
    if (tokenMode !== 'azcli' && tokenMode !== 'none') fail('transport.tokenMode must be azcli (or none, for tests against a fake relay)');
    if (tr.tenant !== undefined && !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(String(tr.tenant))) fail('transport.tenant must be a GUID (tenant id)');
    const framing = tr.framing ?? 'fragments';
    if (framing !== 'fragments' && framing !== 'messages') fail('transport.framing must be fragments or messages');
    prefix = `/${hybridConnection}`;
    if (gw.prefix !== undefined && gw.prefix !== prefix) fail(`gateway.prefix must be left out with the azure-relay transport (it is /${hybridConnection}, the hybrid connection name)`);
    if (publicOrigin === undefined) {
      if (!tr.namespace) fail('gateway.publicOrigin is required with transport.urlOverride');
      publicOrigin = `https://${tr.namespace}`;
    }
    sse = sse ?? 'refuse204';
    if (sse !== 'refuse204') fail('gateway.sse must be refuse204 with the azure-relay transport: the relay buffers HTTP responses, so a server-sent event stream would hang');
    transport = { type: 'azure-relay', namespace: tr.namespace, hybridConnection, tokenMode, tenant: tr.tenant, framing, urlOverride: tr.urlOverride };
  }
  if (sse !== 'pass' && sse !== 'refuse204') fail('gateway.sse must be pass or refuse204');
  let po;
  try { po = new URL(publicOrigin); } catch { fail('gateway.publicOrigin is not a URL'); }
  if ((po.protocol !== 'https:' && po.protocol !== 'http:') || po.pathname !== '/' || po.search || po.hash) fail('gateway.publicOrigin must be an origin such as https://fleet.example.com (no path)');
  if (po.protocol === 'http:' && !isLoopbackUrlHost(po.hostname) && cookieSecure) {
    fail('gateway.publicOrigin is plain http on a network address while gateway.cookieSecure is true: browsers would drop the session cookie. Use https (terminate TLS in front, or transport.tls).');
  }

  // ---- identity
  let identity;
  try {
    identity = resolveIdentity(raw.identity);
    normalizeOidcConfig(identity);
  } catch (e) { fail(e.message.startsWith('identity') ? e.message : `identity: ${e.message}`); }
  if (typeof identity.clientId !== 'string' || identity.clientId === '') fail('identity.clientId is required: the client id the sign-in page uses at the provider');
  const loginToken = identity.loginToken ?? 'access';
  if (loginToken !== 'access' && loginToken !== 'id') fail('identity.loginToken must be access or id');
  const scopes = identity.scopes ?? 'openid profile';
  if (typeof scopes !== 'string' || !/^[\x21-\x7e]+( [\x21-\x7e]+)*$/.test(scopes) || !scopes.split(' ').includes('openid')) {
    fail('identity.scopes must be a space-separated scope list that includes openid');
  }
  const loginMode = identity.loginMode ?? 'oidc';
  if (loginMode !== 'oidc' && loginMode !== 'dev') fail('identity.loginMode must be oidc');
  if (loginMode === 'dev' && identity.preset !== 'dev') fail('identity.loginMode dev is only available with the dev preset (tests only)');
  if (identity.allowInsecureIssuer && identity.preset !== 'dev') fail('identity.allowInsecureIssuer is only available with the dev preset (tests only)');
  if (identity.prompt !== undefined && (typeof identity.prompt !== 'string' || !/^[a-z_ ]+$/.test(identity.prompt))) fail('identity.prompt must be a prompt value such as select_account');

  // ---- roles from explicit assignments, server-side code exchange (presets that need them: google)
  const roleSource = identity.roleSource ?? 'token';
  let assignments = null;
  if (roleSource === 'assignments') {
    if (gw.roleMap !== undefined) fail(`gateway.roleMap has no effect with the ${identity.preset} preset (its tokens carry no roles): assign roles with identity.roleAssignments and identity.domainRoles`);
    if (identity.hostedDomain !== undefined && !isDomainName(identity.hostedDomain)) {
      fail('identity.hostedDomain must be a lower-case domain name such as example.com (only accounts of that Google Workspace domain may sign in)');
    }
    try {
      assignments = parseRoleAssignments(identity.roleAssignments, identity.domainRoles, { hostedDomain: identity.hostedDomain });
    } catch (e) { fail(e.message); }
  } else if (roleSource === 'token') {
    for (const k of ASSIGNMENT_SETTINGS) {
      if (raw.identity[k] !== undefined) fail(`identity.${k} is only available with the google preset (this provider's roles come from its tokens and gateway.roleMap)`);
    }
  } else fail('identity.roleSource must be token or assignments');
  const loginExchange = identity.loginExchange ?? 'browser';
  if (loginExchange !== 'browser' && loginExchange !== 'server') fail('identity.loginExchange must be browser or server');
  let secretSource = null;
  if (loginExchange === 'server') {
    if (loginToken !== 'id') fail('identity.loginToken must be id with the server-side code exchange');
    if (identity.clientSecretFile !== undefined && (typeof identity.clientSecretFile !== 'string' || identity.clientSecretFile === '')) {
      fail('identity.clientSecretFile must be a file name (relative to the folder of the config file); the secret itself never goes in the config file');
    }
    secretSource = clientSecretSource({ file: identity.clientSecretFile, base, env });
    // Checked now so a missing or unprotected secret stops the gateway at start; the value is not kept.
    try { readClientSecret(secretSource, { env }); } catch (e) { fail(e.message); }
  }

  return {
    file,
    envApplied,
    supervisor: { url: `http://${su.host}`, port: supervisorPort },
    gateway: { issuer, audience, keyDir, publicOrigin: po.origin, prefix, cookieSecure, roleMap, sse, maxBodyBytes, maxInflight },
    identity: roleSource === 'token' && loginExchange === 'browser'
      ? { ...identity, loginToken, scopes, loginMode }
      : { ...identity, loginToken, scopes, loginMode, roleSource, assignments, loginExchange, clientSecretSource: secretSource },
    transport,
  };
}

/** Quotes a value for a POSIX shell when it needs it. */
export function shQuote(v) {
  return /^[A-Za-z0-9_./:=@,+%-]+$/.test(v) ? v : `'${String(v).replace(/'/g, "'\\''")}'`;
}

const INSTALLED_SERVE = 'node ~/.apra-fleet/workflows/fleet-sprint/bin/serve.mjs';

/**
 * How to start the supervisor that this gateway fronts. trusted-front mode exists only in
 * apra-fleet builds that include it. Looks, in order, for a supervisor that has the trusted-front auth
 * module: the sibling package of an apra-fleet checkout (packages/apra-fleet-se), then the installed
 * one next to an installed gateway (<install dir>/workflows/fleet-sprint, the layout `apra-fleet
 * install` writes: the gateway in <install dir>/gateway). Falls back to the default installed path,
 * with a note saying what it needs.
 * @param {string} [pkgRoot] - this package's folder (tests pass another one)
 * @returns {{ serve: string, note: string|null }}
 */
export function defaultSupervisorServe(pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')) {
  const parent = path.dirname(pkgRoot);
  for (const se of [path.join(parent, 'apra-fleet-se'), path.join(parent, 'workflows', 'fleet-sprint')]) {
    const serveJs = path.join(se, 'bin', 'serve.mjs');
    if (fs.existsSync(serveJs) && fs.existsSync(path.join(se, 'src', 'supervisor', 'auth.mjs'))) {
      return { serve: `node ${shQuote(serveJs)}`, note: null };
    }
  }
  return {
    serve: INSTALLED_SERVE,
    note: 'no supervisor with trusted-front mode was found next to this gateway; the installed supervisor must be '
      + 'apra-fleet 0.4.7 or newer (its src/supervisor/auth.mjs exists): run apra-fleet install',
  };
}

/** The supervisor settings that match this gateway, as printable command lines. */
export function supervisorCommand({ jwksPath, issuer, audience, supervisorPort, serve: serveOverride }) {
  const env = [
    'FLEET_SUPERVISOR_AUTH=trusted-front',
    `FLEET_SUPERVISOR_FRONT_JWKS=${shQuote(jwksPath)}`,
    `FLEET_SUPERVISOR_FRONT_ISSUER=${shQuote(issuer)}`,
  ];
  if (audience !== DEFAULT_AUDIENCE) env.push(`FLEET_SUPERVISOR_FRONT_AUDIENCE=${shQuote(audience)}`);
  const port = supervisorPort !== 8787 ? ` --port ${supervisorPort}` : '';
  const chosen = serveOverride ? { serve: serveOverride, note: null } : defaultSupervisorServe();
  const serve = chosen.serve;
  // A double-quoted argument for "any shell": Windows paths use forward slashes (node and Windows
  // accept them, and no shell treats them specially), and JSON quoting escapes quotes and backslashes.
  const dq = (v) => JSON.stringify(String(v).split('\\').join('/'));
  const flags = [`--auth trusted-front`, `--front-jwks ${dq(jwksPath)}`, `--front-issuer ${dq(issuer)}`];
  if (audience !== DEFAULT_AUDIENCE) flags.push(`--front-audience ${dq(audience)}`);
  return {
    env: `${env.join(' ')} ${serve}${port} --beads-dir <project>`,
    flags: `${serve}${port} --beads-dir <project> ${flags.join(' ')}`,
    note: chosen.note,
  };
}
