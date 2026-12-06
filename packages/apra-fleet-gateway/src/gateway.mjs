// Wires a validated configuration (src/config.mjs) into a running gateway: keys, identity
// verifier, front, transport.
import { loadOrCreateKeys } from './keys.mjs';
import { createOidcVerifier, trimTrailingSlashes } from './identity/oidc.mjs';
import { createFront } from './front.mjs';
import { assignRoles } from './roles.mjs';
import { readClientSecret, describeSource } from './client-secret.mjs';
import { createCodeExchange } from './identity/code-exchange.mjs';
import { createListenTransport } from './transports/listen.mjs';
import { createAzureRelayTransport } from './transports/azure-relay.mjs';
import { supervisorCommand } from './config.mjs';

/**
 * @param {ReturnType<import('./config.mjs').resolveConfig>} config
 * @param {{ log?: (m: string) => void, fetchImpl?: typeof fetch, webDir?: string, env?: NodeJS.ProcessEnv }} [deps]
 */
export function createGateway(config, { log = (m) => console.log(m), fetchImpl = fetch, webDir, env = process.env } = {}) {
  const g = config.gateway;
  const keys = loadOrCreateKeys(g.keyDir);
  const verifier = createOidcVerifier(config.identity, { fetchImpl, log: (m) => log(`[identity] ${m}`) });
  const id = config.identity;

  // Per-preset capabilities (google): roles from explicit assignments, and the server-side code
  // exchange with the client secret. Every other preset keeps roleMap and the browser-side exchange.
  const rolesFor = id.roleSource === 'assignments'
    ? (user, claims) => assignRoles({ email: user.email, hostedDomain: claims.hd }, id.assignments)
    : null;
  let codeExchange = null;
  if (id.loginExchange === 'server') {
    // Read here (loud failure at start), kept only inside the exchange's closure; never logged.
    const clientSecret = readClientSecret(id.clientSecretSource, { env });
    codeExchange = createCodeExchange({
      verifier, clientId: id.clientId, clientSecret, allowInsecure: id.allowInsecureIssuer === true, fetchImpl,
      log: (m) => log(`[identity] ${m}`),
    });
  }

  async function loginConfig() {
    if (id.loginMode === 'dev') {
      return { mode: 'dev', idpUrl: trimTrailingSlashes(id.issuer), devUsers: id.devUsers || [], loginToken: id.loginToken };
    }
    const m = await verifier.metadata();
    if (codeExchange) {
      // The browser never calls the token endpoint: the gateway redeems the code (exchangePath).
      const out = { mode: 'oidc', exchange: 'server', clientId: id.clientId, scopes: id.scopes, loginToken: id.loginToken, authorizationEndpoint: m.authorizationEndpoint };
      if (id.prompt) out.prompt = id.prompt;
      return out;
    }
    const out = {
      mode: 'oidc', clientId: id.clientId, scopes: id.scopes, loginToken: id.loginToken,
      authorizationEndpoint: m.authorizationEndpoint, tokenEndpoint: m.tokenEndpoint,
    };
    if (id.prompt) out.prompt = id.prompt;
    return out;
  }

  // Fail closed on a supervisor that would not enforce roles: in its default `none` mode a supervisor
  // treats every request as the local operator and ignores the identity assertion, so forwarding to
  // it would give every signed-in user (viewers included) full control. The mode is read from the
  // supervisor's GET /api/whoami (unsigned, over loopback) and cached for a few seconds.
  const modeGuard = createSupervisorModeGuard({ url: config.supervisor.url, fetchImpl, log: (m) => log(`[gateway] ${m}`) });

  const front = createFront({
    upstreamGuard: modeGuard.check,
    rolesFor,
    codeExchange,
    keys,
    verifyToken: (t) => verifier.verify(t),
    loginConfig,
    issuer: g.issuer,
    audience: g.audience,
    roleMap: g.roleMap,
    upstreamUrl: config.supervisor.url,
    prefix: g.prefix,
    publicOrigin: g.publicOrigin,
    cookieSecure: g.cookieSecure,
    sse: g.sse,
    maxBodyBytes: g.maxBodyBytes,
    maxInflight: g.maxInflight,
    webDir,
    log: (m) => log(`[gateway] ${m}`),
  });

  const t = config.transport;
  const transport = t.type === 'listen'
    ? createListenTransport({ front, host: t.host, port: t.port, public: t.public, prefix: g.prefix, tls: t.tls, maxBodyBytes: g.maxBodyBytes, log: (m) => log(`[listen] ${m}`) })
    : createAzureRelayTransport({
      front, namespace: t.namespace, hybridConnection: t.hybridConnection, urlOverride: t.urlOverride, tokenMode: t.tokenMode,
      tenant: t.tenant, framing: t.framing, log: (m) => log(`[azure-relay] ${m}`),
    });

  return {
    keys, verifier, front, transport,
    async start() {
      log(`[gateway] ${keys.created ? 'created a new' : 'loaded the'} signing key (kid ${keys.kid})`);
      log(`[gateway] public JWKS for the supervisor: ${keys.jwksPath}`);
      const cmd = supervisorCommand({ jwksPath: keys.jwksPath, issuer: g.issuer, audience: g.audience, supervisorPort: config.supervisor.port });
      log(`[gateway] supervisor: ${cmd.env}`);
      if (cmd.note) log(`[gateway] note: ${cmd.note}`);
      log(`[gateway] supervisor ${config.supervisor.url}, prefix "${g.prefix}", issuer ${g.issuer}, audience ${g.audience}, identity ${id.preset} (${id.issuer}), sse ${g.sse}`);
      if (!g.cookieSecure) log('[gateway] WARNING: gateway.cookieSecure is false: the session cookie is sent over plain http (tests only)');
      if (id.preset === 'dev') log('[gateway] WARNING: the dev identity preset is for tests only');
      if (codeExchange) log(`[identity] server-side code exchange; client secret from the ${describeSource(id.clientSecretSource)} (value not shown)`);
      if (rolesFor) {
        const n = id.assignments.emails.size;
        const d = [...id.assignments.domains].map(([k, v]) => `${k}=${v}`).join(', ');
        log(`[identity] roles from identity.roleAssignments: ${n} address(es)${d ? `; domain roles: ${d}` : ''}${id.hostedDomain ? `; only accounts of ${id.hostedDomain}` : ''}`);
      }
      if (id.loginMode !== 'dev') {
        // Fetched now so a wrong issuer shows up at start; the gateway keeps running and retries.
        verifier.metadata().then(
          (m) => log(`[identity] provider discovery ok: authorization endpoint ${m.authorizationEndpoint}`),
          () => log('[identity] WARNING: the provider discovery document could not be fetched; the sign-in page is unavailable until it can (retried on demand)'),
        );
      }
      // Read the supervisor's mode now so a wrong supervisor shows up in the log at start.
      modeGuard.check().then(() => {}, () => {});
      await transport.start();
    },
    stop: () => transport.stop(),
  };
}

export const SUPERVISOR_MODE_TTL_MS = 5000;

/**
 * Reads the supervisor's auth mode (GET /api/whoami) at most every `ttlMs` and answers whether the
 * gateway may forward to it. `check()` resolves to null (forward) or `{ status, body }` (refuse).
 * A supervisor that cannot be reached is not refused here: the forwarded request fails on its own.
 * @param {{ url: string, fetchImpl?: typeof fetch, ttlMs?: number, now?: () => number, log?: (m: string) => void }} opts
 */
export function createSupervisorModeGuard({ url, fetchImpl = fetch, ttlMs = SUPERVISOR_MODE_TTL_MS, now = () => Date.now(), log = () => {} }) {
  let cached = null; // { at, verdict }
  let pending = null;
  let lastLogged = null;

  async function probe() {
    let verdict;
    try {
      const r = await fetchImpl(`${trimTrailingSlashes(url)}/api/whoami`, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
      if (r.status === 200) {
        let mode = null;
        try { mode = (await r.json()).mode ?? null; } catch { /* not JSON */ }
        verdict = mode === 'trusted-front' ? { ok: true } : { ok: false, reason: `auth mode "${mode ?? 'unknown'}"` };
      } else if (r.status === 404) {
        verdict = { ok: false, reason: 'no /api/whoami (older than trusted-front mode)' };
      } else {
        verdict = { ok: false, reason: `GET /api/whoami answered HTTP ${r.status}` };
      }
    } catch (e) {
      // Nothing listening: the forwarded request fails on its own (503 supervisor_unreachable). Anything
      // else (a timeout above all: a busy supervisor still receives what is forwarded) is refused.
      const code = e?.cause?.code || e?.code;
      verdict = ['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code)
        ? { ok: true, unreachable: true }
        : { ok: false, reason: `its auth mode could not be read (${e?.name === 'TimeoutError' ? 'timeout' : code || e?.name || 'error'})` };
    }
    const key = verdict.ok ? (verdict.unreachable ? 'unreachable' : 'ok') : verdict.reason;
    if (key !== lastLogged) {
      lastLogged = key;
      if (verdict.ok && !verdict.unreachable) log(`supervisor ${url} is in trusted-front mode`);
      else if (!verdict.ok) log(`WARNING: supervisor ${url}: ${verdict.reason}. It would not enforce roles, so every request is refused (503) until it runs in trusted-front mode.`);
    }
    // An unreachable supervisor is probed again on the next request.
    cached = verdict.unreachable ? null : { at: now(), verdict };
    return verdict;
  }

  async function check() {
    let verdict;
    if (cached && now() - cached.at < ttlMs) verdict = cached.verdict;
    else {
      pending ??= probe().finally(() => { pending = null; });
      verdict = await pending;
    }
    if (verdict.ok) return null;
    return { status: 503, body: { error: 'supervisor_not_trusted_front', reason: verdict.reason } };
  }

  return { check };
}
