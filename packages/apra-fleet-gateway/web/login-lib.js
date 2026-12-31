// Pure helpers of the gateway sign-in page (no DOM access), shared with the tests:
// return-path validation and the OpenID Connect authorization code + PKCE request pieces.
// Runs in browsers and in Node 22 (both have globalThis.crypto with subtle and getRandomValues).

export const RESERVED = '/_gateway';

// Where to go after signing in. `ret` comes from the URL (attacker-controlled), so only a relative
// path under the published prefix is accepted; anything else falls back to the prefix root.
export function safeReturn(ret, prefix) {
  const fallback = `${prefix}/`;
  if (typeof ret !== 'string' || !ret || ret.length > 2048) return fallback;
  if (!ret.startsWith('/') || ret.startsWith('//')) return fallback; // no scheme, no host, no protocol-relative
  // No backslashes (browsers treat them as /), control characters or whitespace.
  if (/[\\\s\x00-\x1f\x7f]/.test(ret)) return fallback;
  if (ret !== prefix && !ret.startsWith(`${prefix}/`) && !ret.startsWith(`${prefix}?`)) return fallback;
  let path;
  try {
    path = new URL(ret, 'https://gateway.invalid').pathname; // resolves dot segments the way the browser will
  } catch {
    return fallback;
  }
  if (path !== prefix && !path.startsWith(`${prefix}/`)) return fallback;
  // Never back into the sign-in, session or logout endpoints.
  if (path === `${prefix}${RESERVED}` || path.startsWith(`${prefix}${RESERVED}/`)) return fallback;
  return ret;
}

// The redirect target actually handed to the browser: always a URL on `origin` (the page's own).
// The path is made relative ("./" plus the rest with every leading slash or backslash removed)
// and resolved against the origin root, so whatever string reaches it can never name another
// scheme or host.
export function sameOriginUrl(p, origin) {
  return new URL('./' + String(p).replace(/^[/\\]+/, ''), origin).href;
}

const b64url = (bytes) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

// A random URL-safe string (PKCE verifier, state, nonce): 32 random bytes -> 43 characters.
export function randomString(bytes = 32) {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

// RFC 7636 S256 code challenge.
export async function pkceChallenge(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(digest));
}

export function buildAuthorizeUrl(cfg, { state, challenge, nonce }) {
  const u = new URL(cfg.authorizationEndpoint);
  const p = u.searchParams;
  p.set('client_id', cfg.clientId);
  p.set('response_type', 'code');
  p.set('redirect_uri', cfg.redirectUri);
  p.set('scope', cfg.scopes);
  p.set('state', state);
  p.set('nonce', nonce);
  p.set('code_challenge', challenge);
  p.set('code_challenge_method', 'S256');
  p.set('response_mode', 'query');
  if (cfg.prompt) p.set('prompt', cfg.prompt);
  return u.toString();
}

export function tokenRequestBody(cfg, code, verifier) {
  return new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: cfg.clientId,
    code,
    redirect_uri: cfg.redirectUri,
    code_verifier: verifier,
  });
}

// What came back from the provider, if anything.
export function parseCallback(search) {
  const q = new URLSearchParams(search);
  if (!q.has('code') && !q.has('error')) return null;
  return {
    code: q.get('code') || '',
    state: q.get('state') || '',
    error: q.get('error') || '',
    errorDescription: (q.get('error_description') || '').slice(0, 300),
  };
}

// The unverified payload of a JWT (the gateway verifies the token; the page only reads `nonce`).
export function decodeJwtPayload(token) {
  try {
    const p = String(token).split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(p + '='.repeat((4 - (p.length % 4)) % 4)));
  } catch {
    return null;
  }
}

// Picks the token to post to the gateway from a token endpoint response, or throws.
export function pickToken(cfg, tokens, nonce) {
  if (!tokens || typeof tokens !== 'object') throw new Error('the token endpoint answered with no tokens');
  if (cfg.loginToken === 'id') {
    if (typeof tokens.id_token !== 'string') throw new Error('the token endpoint returned no ID token');
    const c = decodeJwtPayload(tokens.id_token);
    if (!c || c.nonce !== nonce) throw new Error('the ID token does not belong to this sign-in (nonce mismatch)');
    return tokens.id_token;
  }
  if (typeof tokens.access_token !== 'string') throw new Error('the token endpoint returned no access token');
  return tokens.access_token;
}
