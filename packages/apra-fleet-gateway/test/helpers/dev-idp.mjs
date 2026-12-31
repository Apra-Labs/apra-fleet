// DEVELOPMENT / TEST ONLY OpenID Connect provider stand-in. Generates an RSA key at start (nothing
// committed), publishes a discovery document and a JWKS, and mints RS256 access and ID tokens for a
// fixed set of users on POST /token {"user": "<name>"}. Every value is a placeholder.
import http from 'node:http';
import crypto from 'node:crypto';

export const DEV_USERS = Object.freeze({
  alice: { oid: 'oid-alice', name: 'Alice Admin', preferred_username: 'alice@example.test', roles: ['team.admin', 'team.viewer'] },
  bob: { oid: 'oid-bob', name: 'Bob Viewer', preferred_username: 'bob@example.test', roles: ['team.viewer'] },
  carol: { oid: 'oid-carol', name: 'Carol Operator', preferred_username: 'carol@example.test', roles: ['team.operator'] },
  eve: { oid: 'oid-eve', name: 'Eve Nobody', preferred_username: 'eve@example.test', roles: [] },
});
// Role map that matches the dev users' provider roles.
export const DEV_ROLE_MAP = Object.freeze({ 'team.admin': 'admin', 'team.operator': 'operator', 'team.viewer': 'viewer' });
export const DEV_AUDIENCE = 'fleet-gateway-dev';
const KID = 'dev-idp-key-1';

const b64u = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

export function signRs256(privateKey, header, claims) {
  const h = b64u({ alg: 'RS256', typ: 'JWT', ...header });
  const p = b64u(claims);
  return `${h}.${p}.${crypto.sign('sha256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url')}`;
}

/** Starts the dev provider on a free loopback port. */
export async function startDevIdp({ audience = DEV_AUDIENCE, lifetimeS = 3600 } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' }] };
  let issuer = '';
  const stats = { discovery: 0, jwks: 0, token: 0 };
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
  const send = (res, status, obj) => { res.writeHead(status, { ...cors, 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

  function mint(userName, extra = {}) {
    const u = DEV_USERS[userName];
    if (!u) throw new Error(`unknown dev user ${userName}`);
    const now = Math.floor(Date.now() / 1000);
    const base = { iss: issuer, iat: now, nbf: now, exp: now + lifetimeS, sub: `sub-${userName}`, ...u, ...extra };
    return {
      access_token: signRs256(privateKey, { kid: KID }, { aud: audience, ...base }),
      id_token: signRs256(privateKey, { kid: KID }, { aud: 'fleet-gateway-dev-client', ...base }),
      token_type: 'Bearer',
      expires_in: lifetimeS,
    };
  }

  const server = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (req.method === 'GET' && pathname === '/.well-known/openid-configuration') {
      stats.discovery++;
      return send(res, 200, {
        issuer, jwks_uri: `${issuer}/.well-known/jwks.json`, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`,
        response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
      });
    }
    if (req.method === 'GET' && pathname === '/.well-known/jwks.json') { stats.jwks++; return send(res, 200, jwks); }
    if (req.method === 'POST' && pathname === '/token') {
      stats.token++;
      let raw = '';
      for await (const c of req) if ((raw += c).length > 4096) return send(res, 413, { error: 'too_large' });
      let name;
      try { name = JSON.parse(raw || '{}').user; } catch { return send(res, 400, { error: 'bad_json' }); }
      if (!DEV_USERS[name]) return send(res, 404, { error: 'unknown_user', known: Object.keys(DEV_USERS) });
      return send(res, 200, mint(name));
    }
    send(res, 404, { error: 'not_found' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  issuer = `http://127.0.0.1:${server.address().port}`;
  return {
    issuer, audience, privateKey, kid: KID, stats,
    /** Tokens for a dev user; `extra` overrides claims (e.g. { exp } or { aud }). */
    mint,
    close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); }),
  };
}
