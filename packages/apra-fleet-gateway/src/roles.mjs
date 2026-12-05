// Mapping of identity-provider roles or groups to the supervisor's fleet roles.
export const FLEET_ROLES = Object.freeze(['viewer', 'operator', 'admin']);
export const DEFAULT_ROLE_MAP = Object.freeze({ 'fleet.admin': 'admin', 'fleet.operator': 'operator', 'fleet.viewer': 'viewer' });

/**
 * Validates a role map ({ "<provider role>": "viewer|operator|admin" }) and returns it as a Map,
 * so no prototype key ("constructor", "__proto__") can ever match. Accepts an object, a JSON
 * string, or nothing (the default map).
 */
export function parseRoleMap(value) {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    return new Map(Object.entries(DEFAULT_ROLE_MAP));
  }
  let o = value;
  if (typeof value === 'string') {
    try { o = JSON.parse(value); } catch { throw new Error('roleMap is not valid JSON'); }
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('roleMap must be a JSON object { "<provider role>": "viewer|operator|admin" }');
  const m = new Map();
  for (const [k, v] of Object.entries(o)) {
    if (!FLEET_ROLES.includes(v)) throw new Error(`roleMap value for "${k}" must be one of ${FLEET_ROLES.join(', ')}`);
    m.set(k, v);
  }
  if (m.size === 0) throw new Error('roleMap is empty: nobody could sign in');
  return m;
}

// Provider roles -> fleet roles (deduplicated, in FLEET_ROLES order). Unmapped roles are dropped.
export function mapRoles(providerRoles, roleMap) {
  const got = new Set();
  for (const r of Array.isArray(providerRoles) ? providerRoles : []) {
    const f = roleMap.get(String(r));
    if (f) got.add(f);
  }
  return FLEET_ROLES.filter((r) => got.has(r));
}

// ---------------------------------------------------------------- role assignments
// For providers whose tokens carry no roles or groups (Google): the config file lists who gets which
// fleet role, by verified email address, plus optional per-domain defaults matched against the
// provider's verified hosted-domain claim. Validation is loud (unknown roles, malformed or
// duplicated addresses stop the gateway at start) and uses no regular expression on config input.
//
// Entries are plain email addresses today. An entry with a "<kind>:" prefix (for example
// "group:team@example.com") is reserved for later sources such as a groups lookup and is refused
// for now, so a config written for a later version fails loudly instead of granting nothing silently.

const LABEL_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789-';

/** True for a DNS name such as example.com (lower-case letters, digits, hyphens; two labels or more). */
export function isDomainName(s) {
  if (typeof s !== 'string' || s.length < 3 || s.length > 253) return false;
  const labels = s.split('.');
  if (labels.length < 2) return false;
  for (const l of labels) {
    if (l.length < 1 || l.length > 63 || l.startsWith('-') || l.endsWith('-')) return false;
    for (const c of l) if (!LABEL_CHARS.includes(c)) return false;
  }
  return true;
}

/** True for a plain email address: one "@", a non-empty local part without spaces, a DNS domain. */
export function isEmailAddress(s) {
  if (typeof s !== 'string' || s.length > 320) return false;
  const at = s.indexOf('@');
  if (at < 1 || at !== s.lastIndexOf('@')) return false;
  const local = s.slice(0, at);
  if (local.length > 64) return false;
  for (const c of local) { const code = c.charCodeAt(0); if (code <= 32 || code >= 127 || c === '"' || c === ',' || c === ':') return false; }
  return isDomainName(s.slice(at + 1));
}

/**
 * Validates identity.roleAssignments and identity.domainRoles. Returns
 * { emails: Map<lower-case email, fleet role>, domains: Map<domain, fleet role> }.
 * @param {unknown} roleAssignments { "admin": ["a@example.com"], "operator": [...], "viewer": [...] }
 * @param {unknown} domainRoles { "example.com": "viewer" }
 * @param {{ hostedDomain?: string }} [o]
 */
export function parseRoleAssignments(roleAssignments, domainRoles, { hostedDomain } = {}) {
  const emails = new Map();
  const domains = new Map();
  if (roleAssignments !== undefined) {
    if (!roleAssignments || typeof roleAssignments !== 'object' || Array.isArray(roleAssignments)) {
      throw new Error('identity.roleAssignments must be a JSON object { "admin": [emails], "operator": [emails], "viewer": [emails] }');
    }
    for (const [role, list] of Object.entries(roleAssignments)) {
      if (!FLEET_ROLES.includes(role)) throw new Error(`identity.roleAssignments: unknown role "${role}" (use ${FLEET_ROLES.join(', ')})`);
      if (!Array.isArray(list)) throw new Error(`identity.roleAssignments.${role} must be a list of email addresses`);
      for (const entry of list) {
        if (typeof entry !== 'string' || entry === '') throw new Error(`identity.roleAssignments.${role}: every entry must be an email address`);
        const colon = entry.indexOf(':');
        if (colon > 0 && !entry.slice(0, colon).includes('@')) {
          throw new Error(`identity.roleAssignments.${role}: "${entry}": "${entry.slice(0, colon)}:" entries (such as groups) are not supported yet; list email addresses`);
        }
        const email = entry.trim().toLowerCase();
        if (!isEmailAddress(email)) throw new Error(`identity.roleAssignments.${role}: "${entry}" is not an email address`);
        if (emails.has(email)) {
          const was = emails.get(email);
          throw new Error(was === role
            ? `identity.roleAssignments.${role}: "${entry}" is listed twice`
            : `identity.roleAssignments: "${entry}" is listed under both ${was} and ${role}; list it once, under the role it should have (roles are cumulative: admin includes operator, operator includes viewer)`);
        }
        emails.set(email, role);
      }
    }
  }
  if (domainRoles !== undefined) {
    if (!domainRoles || typeof domainRoles !== 'object' || Array.isArray(domainRoles)) {
      throw new Error('identity.domainRoles must be a JSON object { "<domain>": "viewer|operator|admin" }');
    }
    for (const [domain, role] of Object.entries(domainRoles)) {
      if (!isDomainName(domain)) throw new Error(`identity.domainRoles: "${domain}" is not a lower-case domain name such as example.com`);
      if (!FLEET_ROLES.includes(role)) throw new Error(`identity.domainRoles.${domain} must be one of ${FLEET_ROLES.join(', ')}`);
      if (hostedDomain && domain !== hostedDomain) {
        throw new Error(`identity.domainRoles: "${domain}" can never match: identity.hostedDomain admits only accounts of ${hostedDomain}`);
      }
      domains.set(domain, role);
    }
  }
  if (emails.size === 0 && domains.size === 0) {
    throw new Error('identity.roleAssignments (or identity.domainRoles) is required and must name at least one email address or domain: nobody could sign in');
  }
  return { emails, domains };
}

/**
 * Fleet roles for a verified user under explicit assignments: the role listed for the email address
 * (case-insensitive) and the role of the verified hosted domain, cumulative, in FLEET_ROLES order.
 * The caller guarantees that `email` is verified and `hostedDomain` is the provider's hd claim.
 */
export function assignRoles({ email, hostedDomain }, assignments) {
  const got = new Set();
  const e = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (e && assignments.emails.has(e)) got.add(assignments.emails.get(e));
  const d = typeof hostedDomain === 'string' ? hostedDomain.toLowerCase() : '';
  if (d && assignments.domains.has(d)) got.add(assignments.domains.get(d));
  return FLEET_ROLES.filter((r) => got.has(r));
}
