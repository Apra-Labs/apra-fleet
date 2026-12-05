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
