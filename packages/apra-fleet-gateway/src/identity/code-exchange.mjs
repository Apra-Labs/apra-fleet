// Server-side authorization code exchange (backend-for-frontend) for providers whose token endpoint
// needs a client secret (Google "Web application" clients).
//
// The browser still runs the authorization request (PKCE S256, state, nonce) and checks `state`; it
// then posts { code, codeVerifier, nonce } to <prefix>/_gateway/exchange. The gateway redeems the code
// at the provider's token endpoint with the client secret and the PKCE verifier, verifies the returned
// ID token (signature, issuer, audience, expiry, nonce, the preset's policy checks) and creates the
// session. The token endpoint is ONLY the one in the discovery document of the configured issuer
// (fetched by the verifier); nothing from the request chooses where the gateway connects. The
// redirect URI is computed by the gateway, not taken from the request. The secret never leaves this
// module except in the POST body to that token endpoint, and is scrubbed from every error message.
import { scrubSecret } from '../client-secret.mjs';

const FETCH_TIMEOUT_MS = 10_000;
const MAX_TOKEN_RESPONSE = 64 * 1024;
// OAuth error codes passed on to the sign-in page as they are (RFC 6749 section 5.2, plus the
// redirect URI mismatch some providers report here). Anything else becomes "token_endpoint_error".
const PROVIDER_ERRORS = new Set(['invalid_request', 'invalid_client', 'invalid_grant', 'unauthorized_client',
  'unsupported_grant_type', 'invalid_scope', 'redirect_uri_mismatch']);

export class ExchangeError extends Error {
  /** @param {string} code safe to show the user  @param {string} message for the log (scrubbed) */
  constructor(code, message) { super(message); this.name = 'ExchangeError'; this.code = code; }
}

/**
 * The token endpoint as a URL the gateway may POST the secret to: https (http only when the issuer
 * itself is a test issuer allowed to be http), no credentials, no fragment.
 */
export function checkedTokenEndpoint(raw, { allowInsecure = false } = {}) {
  let u;
  try { u = new URL(raw); } catch { throw new ExchangeError('provider_misconfigured', 'the discovery document has no usable token_endpoint'); }
  if (u.protocol !== 'https:' && !(allowInsecure && u.protocol === 'http:')) throw new ExchangeError('provider_misconfigured', 'the token endpoint is not https');
  if (u.username || u.password || u.hash) throw new ExchangeError('provider_misconfigured', 'the token endpoint URL has credentials or a fragment');
  return u;
}

/**
 * @param {{
 *   verifier: { metadata: () => Promise<{ tokenEndpoint: string }>, verify: (t: string, o?: { nonce?: string }) => Promise<any> },
 *   clientId: string, clientSecret: string, allowInsecure?: boolean,
 *   fetchImpl?: typeof fetch, log?: (m: string) => void,
 * }} o
 */
export function createCodeExchange({ verifier, clientId, clientSecret, allowInsecure = false, fetchImpl = fetch, log = () => {} }) {
  if (typeof clientSecret !== 'string' || clientSecret === '') throw new Error('the server-side code exchange needs the client secret');
  const scrub = (m) => scrubSecret(m, clientSecret);

  /**
   * Redeems one authorization code. Returns what the verifier returns ({ claims, user, exp }).
   * @param {{ code: string, codeVerifier: string, nonce: string, redirectUri: string }} p
   */
  async function exchange({ code, codeVerifier, nonce, redirectUri }) {
    let endpoint;
    try {
      endpoint = checkedTokenEndpoint((await verifier.metadata()).tokenEndpoint, { allowInsecure });
    } catch (e) {
      if (e instanceof ExchangeError) throw e;
      throw new ExchangeError('provider_unavailable', `provider discovery failed: ${scrub(e.message)}`);
    }
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      client_secret: clientSecret,
      code_verifier: codeVerifier,
    });
    let r;
    try {
      r = await fetchImpl(endpoint.href, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: body.toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (e) {
      throw new ExchangeError('provider_unavailable', `token endpoint request failed: ${scrub(e?.cause?.code || e?.name || 'error')}`);
    }
    let text = '';
    try { text = await r.text(); } catch { /* empty */ }
    let tokens = {};
    if (text.length <= MAX_TOKEN_RESPONSE) { try { tokens = JSON.parse(text); } catch { tokens = {}; } }
    if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) tokens = {};
    if (!r.ok) {
      const pe = typeof tokens.error === 'string' && PROVIDER_ERRORS.has(tokens.error) ? tokens.error : 'token_endpoint_error';
      // The provider's own description helps the operator (invalid_client: wrong secret, ...); it is
      // logged scrubbed and never sent to the browser.
      const desc = typeof tokens.error_description === 'string' ? `: ${scrub(tokens.error_description).slice(0, 300)}` : '';
      log(`code exchange refused by the provider: HTTP ${r.status} ${pe}${desc}`);
      throw new ExchangeError(pe, `token endpoint answered HTTP ${r.status} (${pe})`);
    }
    if (typeof tokens.id_token !== 'string' || tokens.id_token === '') throw new ExchangeError('no_id_token', 'the token endpoint returned no ID token');
    try {
      return await verifier.verify(tokens.id_token, { nonce });
    } catch (e) {
      if (e && e.name === 'TokenPolicyError') throw e;
      throw new ExchangeError('invalid_id_token', `the ID token was refused: ${scrub(e?.message || 'error')}`);
    }
  }

  return { exchange };
}
