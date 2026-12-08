// Identity preset for Google sign-in (Google accounts and Google Workspace), OpenID Connect.
//
// Google access tokens are opaque (not JWTs), so the gateway verifies the ID TOKEN: issuer
// https://accounts.google.com (Google also issues the bare "accounts.google.com"), audience = the
// OAuth client id, the sign-in's nonce, and email_verified true. Google tokens carry no roles or
// groups: fleet roles come from identity.roleAssignments / identity.domainRoles in the config file.
//
// Google's token endpoint wants the client secret of a "Web application" OAuth client, so the code is
// redeemed by the GATEWAY (backend-for-frontend), never by the browser: loginExchange "server". The
// secret is read from FLEET_GATEWAY_CLIENT_SECRET or a secret file next to the config file, never
// from the config file itself (see src/client-secret.mjs and docs/identity-providers.md, "Google").
export const name = 'google';

// Settings the config file cannot override with this preset: the issuer and its discovery (where the
// client secret is sent), the token checks and the claims roles are assigned by (the verified email).
export const PINNED = Object.freeze(['issuer', 'issuerAliases', 'discoveryUrl', 'jwksUrl', 'audience', 'audienceClaim',
  'tokenUse', 'userIdClaim', 'emailClaim', 'rolesClaim', 'algorithms', 'loginToken', 'loginExchange', 'requireEmailVerified',
  'roleSource']);

// A Google OAuth client id: "<project number>-<random>.apps.googleusercontent.com".
const SUFFIX = '.apps.googleusercontent.com';
const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789-';

export function isGoogleClientId(s) {
  if (typeof s !== 'string' || !s.endsWith(SUFFIX) || s.length > 200) return false;
  const head = s.slice(0, -SUFFIX.length);
  if (head.length < 3) return false;
  for (const c of head) if (!ID_CHARS.includes(c)) return false;
  return true;
}

/**
 * @param {{ clientId: string }} p
 */
export function build(p) {
  if (!isGoogleClientId(p.clientId)) {
    throw new Error('identity.clientId must be the Google OAuth client id (<number>-<id>.apps.googleusercontent.com, Google Cloud Console > APIs & Services > Credentials)');
  }
  return {
    issuer: 'https://accounts.google.com',
    issuerAliases: ['accounts.google.com'],
    audience: p.clientId,
    audienceClaim: 'aud',
    userIdClaim: ['sub'],
    rolesClaim: 'roles', // not used: roles come from the assignments
    nameClaim: ['name', 'email'],
    emailClaim: ['email'],
    algorithms: ['RS256'],
    clientId: p.clientId,
    scopes: 'openid email profile',
    loginToken: 'id',
    loginExchange: 'server',
    requireEmailVerified: true,
    roleSource: 'assignments',
  };
}
