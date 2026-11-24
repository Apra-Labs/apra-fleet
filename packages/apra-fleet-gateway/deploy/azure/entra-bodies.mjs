// Helper for 02-entra.sh: builds the Microsoft Graph PATCH bodies (JSON files) for the two app
// registrations. Pure local computation: no network, no secrets. Existing ids are preserved so a
// re-run never invalidates tokens or role assignments; new UUIDs are generated only when missing.
//
// Usage:
//   node entra-bodies.mjs api     <existing.json> <apiAppId> <out.json> <plan|apply>
//   node entra-bodies.mjs spa     <existing.json> <apiAppId> <scopeId> <redirectUris,comma,separated> <out.json>
//   node entra-bodies.mjs preauth <existing.json> <scopeId> <spaAppId> <out.json>
// `existing.json` is the output of `az ad app show` (or {} for an app that does not exist yet).
// Prints shell assignments for `api`: SCOPE_ID=... and ROLE_ID_fleet_viewer / _operator / _admin=...
// Other app roles already on the app are kept.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

const [cmd, ...a] = process.argv.slice(2);
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8') || '{}');
const write = (p, o) => fs.writeFileSync(p, JSON.stringify(o, null, 2) + '\n');

export const FLEET_APP_ROLES = [
  ['fleet.viewer', 'Fleet viewer', 'Can view the fleet supervisor dashboard, sprints and history.'],
  ['fleet.operator', 'Fleet operator', 'Can launch, stop and steer sprints in the fleet supervisor (includes viewer).'],
  ['fleet.admin', 'Fleet administrator', 'Full control of the fleet supervisor (includes operator).'],
];

if (cmd === 'api') {
  const [existingPath, apiAppId, out, mode] = a;
  const ex = readJson(existingPath);
  const newId = () => (mode === 'plan' ? '<new-uuid>' : randomUUID());

  const scopes = [...(ex.api?.oauth2PermissionScopes || [])];
  let scope = scopes.find((s) => s.value === 'access_as_user');
  const scopeDef = {
    adminConsentDescription: 'Allow the application to call the fleet gateway on behalf of the signed-in user.',
    adminConsentDisplayName: 'Access the fleet gateway as the signed-in user',
    userConsentDescription: 'Allow the application to call the fleet gateway on your behalf.',
    userConsentDisplayName: 'Access the fleet gateway on your behalf',
    isEnabled: true,
    type: 'User',
    value: 'access_as_user',
  };
  if (scope) Object.assign(scope, scopeDef);
  else { scope = { id: newId(), ...scopeDef }; scopes.push(scope); }

  const roles = [...(ex.appRoles || [])];
  const made = FLEET_APP_ROLES.map(([value, displayName, description]) => {
    let r = roles.find((x) => x.value === value);
    const def = { allowedMemberTypes: ['User'], description, displayName, isEnabled: true, value };
    if (r) Object.assign(r, def);
    else { r = { id: newId(), ...def }; roles.push(r); }
    return r;
  });

  write(out, {
    signInAudience: 'AzureADMyOrg',
    identifierUris: [`api://${apiAppId}`],
    api: { requestedAccessTokenVersion: 2, oauth2PermissionScopes: scopes },
    appRoles: roles,
  });
  console.log(`SCOPE_ID='${scope.id}'`);
  for (const r of made) console.log(`ROLE_ID_${r.value.replace(/\./g, '_')}='${r.id}'`);
} else if (cmd === 'spa') {
  const [existingPath, apiAppId, scopeId, redirects, out] = a;
  const ex = readJson(existingPath);
  const uris = [...new Set([...(ex.spa?.redirectUris || []), ...redirects.split(',').filter(Boolean)])];
  const rra = (ex.requiredResourceAccess || []).filter((r) => r.resourceAppId !== apiAppId);
  rra.push({ resourceAppId: apiAppId, resourceAccess: [{ id: scopeId, type: 'Scope' }] });
  write(out, { signInAudience: 'AzureADMyOrg', spa: { redirectUris: uris }, requiredResourceAccess: rra });
} else if (cmd === 'preauth') {
  const [existingPath, scopeId, spaAppId, out] = a;
  const ex = readJson(existingPath);
  const list = (ex.api?.preAuthorizedApplications || []).map((p) => ({ appId: p.appId, delegatedPermissionIds: [...(p.delegatedPermissionIds || [])] }));
  let p = list.find((x) => x.appId === spaAppId);
  if (!p) { p = { appId: spaAppId, delegatedPermissionIds: [] }; list.push(p); }
  if (!p.delegatedPermissionIds.includes(scopeId)) p.delegatedPermissionIds.push(scopeId);
  write(out, { api: { preAuthorizedApplications: list } });
} else {
  console.error('unknown subcommand');
  process.exit(2);
}
