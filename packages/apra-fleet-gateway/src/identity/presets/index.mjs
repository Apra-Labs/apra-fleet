// Identity presets: plain configuration objects for known providers. A preset only fills in
// settings; anything set explicitly in the identity section of the config file wins.
import * as entra from './entra.mjs';
import * as cognito from './cognito.mjs';
import * as dev from './dev.mjs';
import * as google from './google.mjs';

export const PRESETS = Object.freeze({ [entra.name]: entra, [cognito.name]: cognito, [google.name]: google, [dev.name]: dev });

// Keys a preset consumes (its parameters), never passed on as identity settings themselves.
const PRESET_PARAMS = new Set(['preset', 'tenantId', 'apiAppId', 'scope', 'region', 'userPoolId']);

/** Applies identity.preset (if any) and returns the merged identity settings. */
export function resolveIdentity(identity) {
  if (!identity || typeof identity !== 'object') throw new Error('the config file needs an "identity" section');
  let base = {};
  if (identity.preset !== undefined) {
    const p = PRESETS[identity.preset];
    if (!p) throw new Error(`unknown identity.preset "${identity.preset}" (use ${Object.keys(PRESETS).join(', ')}, or none for a generic OpenID Connect provider)`);
    base = p.build(identity);
    // A preset may pin settings its security depends on (google: where the ID token comes from, which
    // claims identify the user, where the client secret is sent). Setting one explicitly is refused.
    for (const k of p.PINNED || []) {
      if (identity[k] !== undefined) throw new Error(`identity.${k} cannot be set with the ${identity.preset} preset (it is fixed by the preset)`);
    }
  }
  const out = { ...base };
  for (const [k, v] of Object.entries(identity)) if (!PRESET_PARAMS.has(k) && v !== undefined) out[k] = v;
  out.preset = identity.preset || 'generic';
  return out;
}
