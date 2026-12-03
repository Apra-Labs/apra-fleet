// Nearest-tier rule for a member's declared model_tiers. The tiers a member
// serves are the keys present in its model_tiers; a request for a tier it does
// not serve resolves to the NEAREST served tier, rounding down first, then up.
// Shared by execute_prompt (what runs) and model pricing (what it costs), so
// the two never disagree.

export type ModelTier = 'cheap' | 'standard' | 'premium';
export const MODEL_TIERS: readonly ModelTier[] = ['cheap', 'standard', 'premium'];

/**
 * The served tier a request resolves to: the requested tier when served, else
 * the nearest lower served tier, else the nearest higher one. null when the
 * map serves no tier at all.
 */
export function nearestServedTier(
  modelTiers: { cheap?: string; standard?: string; premium?: string },
  requested: ModelTier,
): ModelTier | null {
  const served = (t: ModelTier) => Boolean(modelTiers[t]);
  const idx = MODEL_TIERS.indexOf(requested);
  if (idx < 0) return null;
  if (served(requested)) return requested;
  for (let i = idx - 1; i >= 0; i--) if (served(MODEL_TIERS[i])) return MODEL_TIERS[i];
  for (let i = idx + 1; i < MODEL_TIERS.length; i++) if (served(MODEL_TIERS[i])) return MODEL_TIERS[i];
  return null;
}

/**
 * The result line naming the tiers a PARTIAL model_tiers map serves (some
 * tier missing); '' for a full map or none. A partial map limits which tier
 * dispatches route to the member, so register/update say so explicitly.
 */
export function servedTiersNote(
  modelTiers: { cheap?: string; standard?: string; premium?: string } | undefined | null,
): string {
  if (!modelTiers) return '';
  const served = MODEL_TIERS.filter((t) => Boolean(modelTiers[t]));
  if (served.length === 0 || served.length === MODEL_TIERS.length) return '';
  return `  Serves:  ${served.join(', ')} (only these tiers; other tier requests resolve to the nearest served tier, and fleet-sprint routes those tiers to other members)\n`;
}
