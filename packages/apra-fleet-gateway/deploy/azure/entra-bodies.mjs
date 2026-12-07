// Helper for 02-entra.sh: builds the Microsoft Graph PATCH bodies (JSON files) for the two app
// registrations. Pure local computation: no network, no secrets. Existing ids are preserved so a
// re-run never invalidates tokens or role assignments; new UUIDs are generated only when missing.
//
// Usage:
//   node entra-bodies.mjs api     <existing.json> <apiAppId> <out.json> <plan|apply> <ids.json>
//   node entra-bodies.mjs spa     <existing.json> <apiAppId> <scopeId> <redirectUris,comma,separated> <out.json>
//   node entra-bodies.mjs preauth <existing.json> <scopeId> <spaAppId> <out.json>
// `existing.json` is the output of `az ad app show` (or {} for an app that does not exist yet).
// `api` also writes <ids.json>: {"SCOPE_ID": ..., "ROLE_ID_fleet_viewer": ..., ...} (each a GUID, or
// <new-uuid> in a plan). Nothing is printed, and 02-entra.sh never evaluates this helper's output.
// Other app roles already on the app are kept.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

const [cmd, ...a] = process.argv.slice(2);
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8') || '{}');
const write = (p, o) => fs.writeFileSync(p, JSON.stringify(o, null, 2) + '\n');

// An id that goes back to 02-entra.sh: a GUID (from Entra or randomUUID) or the plan placeholder.
function checkedId(id) {
  const s = String(id);
  if (s === '<new-uuid>' || /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(s)) return s;
  console.error('unexpected id in the app registration (not a GUID)');
  process.exit(1);
}

export const FLEET_APP_ROLES = [
  ['fleet.viewer', 'Fleet viewer', 'Can view the fleet supervisor dashboard, sprints and history.'],
  ['fleet.operator', 'Fleet operator', 'Can launch, stop and steer sprints in the fleet supervisor (includes viewer).'],
  ['fleet.admin', 'Fleet administrator', 'Full control of the fleet supervisor (includes operator).'],
];

if (cmd === 'api') {
  const [existingPath, apiAppId, out, mode, idsOut] = a;
  if (!idsOut) { console.error('usage: entra-bodies.mjs api <existing.json> <apiAppId> <out.json> <plan|apply> <ids.json>'); process.exit(2); }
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
  const ids = { SCOPE_ID: checkedId(scope.id) };
  for (const r of made) ids[`ROLE_ID_${r.value.split('.').join('_')}`] = checkedId(r.id);
  write(idsOut, ids);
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
