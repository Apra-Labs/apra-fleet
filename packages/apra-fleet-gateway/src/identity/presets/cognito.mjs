// Identity preset for Amazon Cognito user pools. UNTESTED against a real user pool.
//
// Cognito access tokens carry no `aud`: the app client id is in `client_id`, and `token_use` is
// "access". Groups are in `cognito:groups`; the stable user id is `sub`. The access token has
// `username` but no email, so the email and name fall back to `username`.
// See docs/identity-providers.md ("Amazon Cognito").
const REGION_RE = /^[a-z]{2}(-[a-z]+)+-\d+$/;
const POOL_RE = /^[a-z]{2}(-[a-z]+)+-\d+_[A-Za-z0-9]+$/;
const CLIENT_RE = /^[A-Za-z0-9]{1,128}$/;

export const name = 'cognito';

/**
 * @param {{ region: string, userPoolId: string, clientId: string }} p
 */
export function build(p) {
  if (typeof p.region !== 'string' || !REGION_RE.test(p.region)) throw new Error('identity.region must be a region name such as eu-west-1');
  if (typeof p.userPoolId !== 'string' || !POOL_RE.test(p.userPoolId)) throw new Error('identity.userPoolId must look like <region>_<id>');
  if (typeof p.clientId !== 'string' || !CLIENT_RE.test(p.clientId)) throw new Error('identity.clientId must be the app client id');
  return {
    issuer: `https://cognito-idp.${p.region}.amazonaws.com/${p.userPoolId}`,
    audience: p.clientId,
    audienceClaim: 'client_id',
    tokenUse: 'access',
    userIdClaim: ['sub'],
    rolesClaim: 'cognito:groups',
    nameClaim: ['name', 'username'],
    emailClaim: ['email', 'username'],
    algorithms: ['RS256'],
    clientId: p.clientId,
    scopes: 'openid email profile',
    loginToken: 'access',
  };
}
