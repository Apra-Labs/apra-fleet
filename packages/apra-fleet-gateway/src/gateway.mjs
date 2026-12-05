// Wires a validated configuration (src/config.mjs) into a running gateway: keys, identity
// verifier, front, transport.
import { loadOrCreateKeys } from './keys.mjs';
import { createOidcVerifier } from './identity/oidc.mjs';
import { createFront } from './front.mjs';
import { createListenTransport } from './transports/listen.mjs';
import { createAzureRelayTransport } from './transports/azure-relay.mjs';
import { supervisorCommand } from './config.mjs';

/**
 * @param {ReturnType<import('./config.mjs').resolveConfig>} config
 * @param {{ log?: (m: string) => void, fetchImpl?: typeof fetch, webDir?: string }} [deps]
 */
export function createGateway(config, { log = (m) => console.log(m), fetchImpl = fetch, webDir } = {}) {
  const g = config.gateway;
  const keys = loadOrCreateKeys(g.keyDir);
  const verifier = createOidcVerifier(config.identity, { fetchImpl, log: (m) => log(`[identity] ${m}`) });
  const id = config.identity;

  async function loginConfig() {
    if (id.loginMode === 'dev') {
      return { mode: 'dev', idpUrl: id.issuer.replace(/\/+$/, ''), devUsers: id.devUsers || [], loginToken: id.loginToken };
    }
    const m = await verifier.metadata();
    const out = {
      mode: 'oidc', clientId: id.clientId, scopes: id.scopes, loginToken: id.loginToken,
      authorizationEndpoint: m.authorizationEndpoint, tokenEndpoint: m.tokenEndpoint,
    };
    if (id.prompt) out.prompt = id.prompt;
    return out;
  }

  const front = createFront({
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
      if (id.loginMode !== 'dev') {
        // Fetched now so a wrong issuer shows up at start; the gateway keeps running and retries.
        verifier.metadata().then(
          (m) => log(`[identity] provider discovery ok: authorization endpoint ${m.authorizationEndpoint}`),
          () => log('[identity] WARNING: the provider discovery document could not be fetched; the sign-in page is unavailable until it can (retried on demand)'),
        );
      }
      await transport.start();
    },
    stop: () => transport.stop(),
  };
}
