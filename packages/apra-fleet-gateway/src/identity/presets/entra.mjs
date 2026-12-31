// Identity preset for Microsoft Entra ID (v2.0 endpoints, v2 access tokens).
//
// Expects two app registrations (see docs/identity-providers.md and deploy/azure/):
//   * an API app whose v2 access tokens carry aud = <apiAppId> and the assigned app roles in `roles`
//     (api.requestedAccessTokenVersion = 2, scope access_as_user, app roles fleet.viewer/operator/admin);
//   * a single-page-application client (<clientId>) whose redirect URI is the gateway sign-in page.
// The user id is the directory object id (`oid`), stable across apps in the tenant.
const GUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export const name = 'entra';

/**
 * @param {{ tenantId: string, apiAppId: string, clientId: string, scope?: string }} p
 */
export function build(p) {
  if (typeof p.tenantId !== 'string' || !GUID_RE.test(p.tenantId)) throw new Error('identity.tenantId must be the directory (tenant) id, a GUID');
  if (typeof p.apiAppId !== 'string' || !GUID_RE.test(p.apiAppId)) throw new Error('identity.apiAppId must be the API app registration client id, a GUID');
  if (typeof p.clientId !== 'string' || !GUID_RE.test(p.clientId)) throw new Error('identity.clientId must be the sign-in (SPA) app registration client id, a GUID');
  const scope = p.scope || `api://${p.apiAppId}/access_as_user`;
  return {
    issuer: `https://login.microsoftonline.com/${p.tenantId}/v2.0`,
    audience: p.apiAppId,
    audienceClaim: 'aud',
    userIdClaim: ['oid'],
    rolesClaim: 'roles',
    nameClaim: ['name'],
    emailClaim: ['preferred_username', 'email'],
    algorithms: ['RS256'],
    clientId: p.clientId,
    scopes: `openid profile ${scope}`,
    loginToken: 'access',
    prompt: 'select_account',
  };
}
