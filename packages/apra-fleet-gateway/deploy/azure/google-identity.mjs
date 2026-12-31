// Helper for 03-gateway-config.sh --identity google: builds the "identity" section of gateway.json
// for Google sign-in and validates it with the gateway's own rules (so a typo fails here, in the dry
// run, not at the gateway's start). Pure local computation: no network, and NO SECRET: the OAuth
// client secret is never an input or an output of this helper.
//
// Usage:
//   node google-identity.mjs --client-id ID [--hosted-domain DOMAIN] [--domain-role ROLE]
//        [--roles-file FILE] [--admin EMAIL ...] [--operator EMAIL ...] [--viewer EMAIL ...]
// Roles file: one "<role> <email> [<email> ...]" per line (role: admin, operator or viewer); blank
// lines and lines starting with # are ignored. Entries from the file and the flags are merged;
// an identical role and address given twice counts once.
// --domain-role gives every account of --hosted-domain (the verified hd claim) that role.
// Prints the identity object as JSON, indented to sit under "identity": in gateway.json.
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { parseRoleAssignments, isDomainName, FLEET_ROLES } from '../../src/roles.mjs';
import { isGoogleClientId } from '../../src/identity/presets/google.mjs';

function die(m) { process.stderr.write(`ERROR: ${m}\n`); process.exit(1); }

let values;
try {
  ({ values } = parseArgs({
    args: process.argv.slice(2), strict: true,
    options: {
      'client-id': { type: 'string' }, 'hosted-domain': { type: 'string' }, 'domain-role': { type: 'string' },
      'roles-file': { type: 'string' }, admin: { type: 'string', multiple: true },
      operator: { type: 'string', multiple: true }, viewer: { type: 'string', multiple: true },
    },
  }));
} catch (e) { die(e.message); }

const clientId = values['client-id'] || '';
if (!clientId) die('the Google OAuth client id is missing: pass --client-id <id>.apps.googleusercontent.com (or set GOOGLE_CLIENT_ID in config.env)');
if (!isGoogleClientId(clientId)) die(`"${clientId}" is not a Google OAuth client id (<number>-<id>.apps.googleusercontent.com)`);
const hostedDomain = values['hosted-domain'] || '';
if (hostedDomain && !isDomainName(hostedDomain)) die(`--hosted-domain "${hostedDomain}" is not a lower-case domain name such as example.com`);
const domainRole = values['domain-role'] || '';
if (domainRole && !hostedDomain) die('--domain-role needs --hosted-domain (the domain whose accounts get that role)');
if (domainRole && !FLEET_ROLES.includes(domainRole)) die(`--domain-role must be one of ${FLEET_ROLES.join(', ')}`);

const pairs = []; // [role, email, where]
if (values['roles-file']) {
  let text;
  try { text = fs.readFileSync(values['roles-file'], 'utf8'); } catch (e) { die(`cannot read the roles file ${values['roles-file']}: ${e.code || e.message}`); }
  text.split(/\r?\n/).forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return;
    const [role, ...emails] = t.split(/[\s,]+/).filter(Boolean);
    if (!FLEET_ROLES.includes(role)) die(`${values['roles-file']} line ${i + 1}: "${role}" is not a role (use ${FLEET_ROLES.join(', ')} followed by email addresses)`);
    if (emails.length === 0) die(`${values['roles-file']} line ${i + 1}: no email address after "${role}"`);
    for (const e of emails) pairs.push([role, e]);
  });
}
for (const role of FLEET_ROLES) for (const e of values[role] || []) pairs.push([role, e]);

const roleAssignments = {};
const seen = new Set();
for (const [role, email] of pairs) {
  const key = `${role} ${email.toLowerCase()}`;
  if (seen.has(key)) continue;
  seen.add(key);
  (roleAssignments[role] ||= []).push(email);
}
const identity = { preset: 'google', clientId };
if (hostedDomain) identity.hostedDomain = hostedDomain;
if (Object.keys(roleAssignments).length) identity.roleAssignments = roleAssignments;
if (domainRole) identity.domainRoles = { [hostedDomain]: domainRole };
try {
  parseRoleAssignments(identity.roleAssignments, identity.domainRoles, { hostedDomain: hostedDomain || undefined });
} catch (e) {
  die(`${e.message}. Give roles with --admin/--operator/--viewer <email>, a roles file (--roles-file, default <gateway home>/google-roles.txt), or --hosted-domain with --domain-role.`);
}
process.stdout.write(JSON.stringify(identity, null, 2).split('\n').join('\n  '));
