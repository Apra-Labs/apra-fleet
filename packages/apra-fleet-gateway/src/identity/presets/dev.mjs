// Identity preset for the development identity provider used by the tests (test/helpers/dev-idp.mjs).
// TESTS ONLY: it accepts a plain-http issuer and the sign-in page shows a user picker instead of a
// provider redirect. Tokens are still fully verified against the dev provider's published keys.
export const name = 'dev';

/**
 * @param {{ issuer: string, audience?: string, devUsers?: string[] }} p
 */
export function build(p) {
  if (typeof p.issuer !== 'string' || !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(p.issuer)) {
    throw new Error('the dev identity preset only accepts a loopback http issuer (tests only)');
  }
  return {
    issuer: p.issuer,
    allowInsecureIssuer: true,
    audience: p.audience || 'fleet-gateway-dev',
    algorithms: ['RS256'],
    clientId: 'fleet-gateway-dev',
    scopes: 'openid profile',
    loginToken: 'access',
    loginMode: 'dev',
    devUsers: Array.isArray(p.devUsers) ? p.devUsers : ['alice', 'bob', 'carol', 'eve'],
  };
}
