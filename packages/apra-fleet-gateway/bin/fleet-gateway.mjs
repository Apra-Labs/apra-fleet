#!/usr/bin/env node
// fleet-gateway: identity-aware gateway in front of the fleet supervisor.
//   fleet-gateway run   --config <file.json> [--public]
//   fleet-gateway keys  --config <file.json>
//   fleet-gateway check --config <file.json>
import { parseArgs } from 'node:util';
import http from 'node:http';
import fs from 'node:fs';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { loadConfig, ConfigError, supervisorCommand, ENV_OVERRIDES } from '../src/config.mjs';
import { loadOrCreateKeys } from '../src/keys.mjs';
import { createOidcVerifier } from '../src/identity/oidc.mjs';
import { createGateway } from '../src/gateway.mjs';
import { CLIENT_SECRET_ENV, describeSource } from '../src/client-secret.mjs';

const USAGE = `Usage: fleet-gateway <command> --config <file.json> [options]

Identity-aware gateway in front of the fleet supervisor: signs people in with an OpenID Connect
provider, keeps a session cookie, and vouches for every request to the supervisor (on loopback)
with a short-lived signed assertion.

Commands:
  run     Start the gateway (creates the signing key on first start).
  keys    Create the signing key if needed; print the jwks.json path and the matching
          supervisor command line.
  check   Validate the config, reach the supervisor (GET /api/health on loopback) and fetch the
          identity provider's discovery document. Exit status 1 on any failure.

Options:
  --config <file>   Config file (JSON). Also FLEET_GATEWAY_CONFIG.
  --public          listen transport: allow a non-loopback transport.host.
  -h, --help        Show this help.

Environment overrides (win over the config file):
${Object.entries(ENV_OVERRIDES).map(([k, v]) => `  ${k.padEnd(34)} ${v}`).join('\n')}

OAuth client secret (google preset only; never in the config file):
  ${CLIENT_SECRET_ENV.padEnd(34)} the secret; without it, the file identity.clientSecretFile
  ${''.padEnd(34)} (default: client-secret next to the config file, mode 0600)

Docs: README.md, docs/identity-providers.md, docs/transports.md, docs/security.md in this package.`;

function getHealth(url) {
  return new Promise((resolve) => {
    const req = http.get(`${url}/api/health`, { timeout: 5000 }, (res) => {
      res.resume();
      resolve({ ok: res.statusCode === 200, status: res.statusCode });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ ok: false, error: e.code || e.message }));
  });
}

/** GET <url>/api/whoami unsigned (as a local process): the supervisor's auth mode, or why not. */
function getAuthMode(url) {
  return new Promise((resolve) => {
    const req = http.get(`${url}/api/whoami`, { timeout: 5000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve({ status: res.statusCode });
        try { resolve({ mode: JSON.parse(Buffer.concat(chunks).toString('utf8')).mode ?? null, status: 200 }); } catch { resolve({ mode: null, status: 200 }); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ error: e.code || e.message }));
  });
}

export async function main(argv = process.argv.slice(2), { env = process.env, out = console.log, err = console.error } = {}) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true, strict: true,
      options: { config: { type: 'string' }, public: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
    });
  } catch (e) {
    err(`Error: ${e.message}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const cmd = positionals[0];
  if (values.help || !cmd || cmd === 'help') { out(USAGE); return cmd || values.help ? 0 : 2; }
  if (!['run', 'keys', 'check'].includes(cmd) || positionals.length > 1) { err(`Error: unknown command "${positionals.join(' ')}"\n\n${USAGE}`); return 2; }
  const file = values.config || env.FLEET_GATEWAY_CONFIG;
  if (!file) { err('Error: --config <file.json> is required (or set FLEET_GATEWAY_CONFIG)'); return 2; }

  let config;
  try {
    config = loadConfig({ file, env, overrides: { public: values.public === true } });
  } catch (e) {
    if (e instanceof ConfigError) { err(`Error: ${e.message}`); return 1; }
    throw e;
  }
  if (config.envApplied.length) out(`environment overrides applied: ${config.envApplied.join(', ')}`);

  if (cmd === 'keys') {
    let keys;
    try { keys = loadOrCreateKeys(config.gateway.keyDir); } catch (e) { err(`Error: ${e.message}`); return 1; }
    const c = supervisorCommand({ jwksPath: keys.jwksPath, issuer: config.gateway.issuer, audience: config.gateway.audience, supervisorPort: config.supervisor.port });
    out(`${keys.created ? 'created a new' : 'existing'} signing key, kid ${keys.kid}`);
    out(`private key (keep it on this machine, readable only by the gateway's account): ${keys.keyPath}`);
    out(`public JWKS for the supervisor: ${keys.jwksPath}`);
    out('');
    out('Start the supervisor in trusted-front mode, on loopback (POSIX shell):');
    out(`  ${c.env}`);
    out('or with flags (any shell):');
    out(`  ${c.flags}`);
    if (c.note) out(`note: ${c.note}`);
    return 0;
  }

  if (cmd === 'check') {
    let failures = 0;
    out(`[ OK ] config ${config.file}: transport ${config.transport.type}, prefix "${config.gateway.prefix}", public origin ${config.gateway.publicOrigin}`);
    const h = await getHealth(config.supervisor.url);
    if (h.ok) {
      out(`[ OK ] supervisor answers GET ${config.supervisor.url}/api/health`);
      // A supervisor that is not in trusted-front mode ignores the gateway's assertions and so does not
      // enforce roles (every signed-in user could do everything): a failed check, not a note.
      const a = await getAuthMode(config.supervisor.url);
      if (a.mode === 'trusted-front') {
        out("[ OK ] supervisor auth mode: trusted-front (it verifies this gateway's assertions and enforces roles)");
      } else if (a.mode) {
        failures++;
        out(`[FAIL] supervisor auth mode is "${a.mode}", not trusted-front: it would not enforce roles. Restart it with the settings "keys" prints.`);
      } else if (a.status === 404) {
        failures++;
        out('[FAIL] the supervisor has no /api/whoami: it predates trusted-front mode (needs apra-fleet 0.4.7 or newer).');
      } else {
        failures++;
        out(`[FAIL] could not read the supervisor's auth mode (GET /api/whoami: ${a.error || `HTTP ${a.status}`}).`);
      }
    } else { failures++; out(`[FAIL] supervisor at ${config.supervisor.url}: ${h.error || `HTTP ${h.status}`} (is it running, on this port?)`); }
    if (config.identity.loginMode === 'dev') out('[ .. ] identity: dev preset (tests only)');
    {
      try {
        const m = await createOidcVerifier(config.identity).metadata();
        out(`[ OK ] identity provider discovery: issuer ${m.issuer}`);
        out(`       authorization endpoint ${m.authorizationEndpoint}`);
        out(`       token endpoint         ${m.tokenEndpoint}`);
        out(`       sign-in redirect URI to register at the provider: ${config.gateway.publicOrigin}${config.gateway.prefix}/_gateway/login`);
      } catch (e) {
        failures++;
        out(`[FAIL] identity provider discovery (${config.identity.issuer}): ${e.message}`);
      }
    }
    if (config.identity.loginExchange === 'server') {
      out(`[ OK ] OAuth client secret: ${describeSource(config.identity.clientSecretSource)} (value not shown; the gateway redeems sign-in codes itself)`);
    }
    try {
      const keys = loadOrCreateKeys(config.gateway.keyDir, { create: false });
      out(`[ OK ] signing key present (kid ${keys.kid}); JWKS ${keys.jwksPath}`);
    } catch (e) {
      out(`[ .. ] ${e.message} (run creates it on first start)`);
    }
    out(failures ? `${failures} check(s) failed.` : 'All checks passed.');
    return failures ? 1 : 0;
  }

  // run
  let gw;
  try {
    gw = createGateway(config, { log: (m) => out(m), env });
    await gw.start();
  } catch (e) {
    err(`Error: ${e.message}`);
    return 1;
  }
  // Last resort: a connection-level error that escaped every socket's own handling must not take the
  // gateway down. Anything else is a real bug: log it and exit non-zero so a supervisor restarts us.
  const CONNECTION_ERRORS = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNABORTED']);
  process.on('uncaughtException', (e) => {
    if (CONNECTION_ERRORS.has(e?.code)) { err(`ignored stray connection error: ${e.code} (${e.syscall || 'unknown'})`); return; }
    err(`fatal: ${e?.stack || e}`);
    process.exit(1);
  });
  const shutdown = () => { Promise.resolve(gw.stop()).finally(() => setTimeout(() => process.exit(0), 600).unref()); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return null; // keep running
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(fs.realpathSync(process.argv[1])).href === pathToFileURL(fs.realpathSync(fileURLToPath(import.meta.url))).href;
  } catch {
    return false;
  }
}
if (isMainModule()) {
  main().then((code) => { if (code !== null) process.exitCode = code; }, (e) => { console.error(e?.stack || e); process.exitCode = 1; });
}
