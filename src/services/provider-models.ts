import type { Agent, SSHExecResult } from '../types.js';
import type { ProviderAdapter, ModelCatalogEntry, InvalidModelRejection } from '../providers/provider.js';
import { getStrategy } from './strategy.js';
import { getOsCommands } from '../os/index.js';
import { getAgentOS, getAgentShell } from '../utils/agent-helpers.js';
import { stageAuthEnv, removeMemberSecretFile } from './member-secret-env.js';

export type ModelListExecFn = (command: string, timeoutMs?: number) => Promise<SSHExecResult>;

const LIST_MODELS_TIMEOUT_MS = 30_000;
/** How long a dispatch reuses a member's listing (see ListModelsOptions.cache). */
const LIST_MODELS_CACHE_TTL_MS = 10 * 60_000;
const listingCache = new Map<string, { at: number; entries: ModelCatalogEntry[] }>();
const cacheKey = (agent: Agent, provider: ProviderAdapter) => `${agent.id}:${provider.name}`;

export interface ListModelsOptions {
  /** Upper bound for the listing command (default 30s; a smaller value wins). */
  timeoutMs?: number;
  /** Reuse a successful listing of this member for a few minutes, and store
   *  a new one. Failed listings are never cached. */
  cache?: boolean;
}

/** Drops a member's cached listing (e.g. when its first model was refused too). */
export function forgetProviderModels(agent: Agent, provider: ProviderAdapter): void {
  listingCache.delete(cacheKey(agent, provider));
}

/**
 * Runs the provider CLI's model listing on the member (wrapped for the
 * member's OS and shell by OsCommands.agentCommand) and returns the catalog in
 * the CLI's order. null when the provider has no listing, the command fails,
 * or it lists nothing -- callers must treat that as "unknown", never as "no
 * models are valid".
 */
export async function listProviderModels(
  agent: Agent,
  provider: ProviderAdapter,
  exec?: ModelListExecFn,
  options: ListModelsOptions = {},
): Promise<ModelCatalogEntry[] | null> {
  if (!provider.listModelsArgs || !provider.parseModelList) return null;
  if (options.cache) {
    const hit = listingCache.get(cacheKey(agent, provider));
    if (hit && Date.now() - hit.at < LIST_MODELS_CACHE_TTL_MS) return hit.entries;
  }
  // The listing authenticates like a dispatch does: the member's stored auth
  // env vars are staged for this one command (never put on its command line).
  const run: ModelListExecFn = exec ?? (async (cmd, t) => {
    const staged = await stageAuthEnv(agent);
    try {
      return await getStrategy(agent).execCommand(staged.prefix + cmd, t, t);
    } catch (err) {
      if (staged.path) await removeMemberSecretFile(agent, staged.path).catch(() => undefined);
      throw err;
    }
  });
  const cmd = getOsCommands(getAgentOS(agent), getAgentShell(agent)).agentCommand(provider, provider.listModelsArgs());
  try {
    const timeoutMs = Math.max(1, Math.min(LIST_MODELS_TIMEOUT_MS, options.timeoutMs ?? LIST_MODELS_TIMEOUT_MS));
    const r = await run(cmd, timeoutMs);
    if (r.code !== 0) return null;
    const entries = provider.parseModelList(r.stdout ?? '');
    if (entries.length === 0) return null;
    if (options.cache) listingCache.set(cacheKey(agent, provider), { at: Date.now(), entries });
    return entries;
  } catch {
    return null;
  }
}

/**
 * The model to retry an invalid-model rejection with: the first model the
 * catalog lists (the CLI lists its best model first). Falls back to mapping the
 * first name the rejection lists back to its id via the catalog. null when
 * neither yields a model different from the rejected one.
 */
export function pickFallbackModel(
  rejectedModel: string,
  rejection: InvalidModelRejection,
  catalog: ModelCatalogEntry[] | null,
): string | null {
  if (!catalog || catalog.length === 0) return null;
  const candidates: string[] = [catalog[0].id];
  const firstListed = rejection.availableNames[0];
  if (firstListed) {
    const mapped = catalog.find(e => e.displayName === firstListed || e.id === firstListed);
    if (mapped) candidates.push(mapped.id);
  }
  return candidates.find(c => c !== rejectedModel) ?? null;
}

/** The names to show a caller as valid: catalog ids (with display names)
 *  when known, else the names the rejection itself listed. */
export function describeAvailableModels(rejection: InvalidModelRejection | null, catalog: ModelCatalogEntry[] | null): string[] {
  if (catalog && catalog.length > 0) {
    return catalog.map(e => (e.displayName ? `${e.id} (${e.displayName})` : e.id));
  }
  return rejection?.availableNames ?? [];
}

export interface ModelTierValidation {
  warnings: string[];
}

/**
 * Checks model_tiers against the provider's model listing on the member.
 * Warns (never refuses) for ids the listing does not contain, like
 * validateOpenCodeModelTiers; when the listing cannot be run, warns that the
 * tiers were saved unchecked. Returns no warnings for a provider without a
 * listing.
 */
export async function validateProviderModelTiers(
  agent: Agent,
  provider: ProviderAdapter,
  modelTiers: { cheap?: string; standard?: string; premium?: string },
  exec?: ModelListExecFn,
): Promise<ModelTierValidation> {
  if (!provider.listModelsArgs || !provider.parseModelList) return { warnings: [] };
  const specified = Object.entries(modelTiers)
    .filter(([, v]) => !!v)
    .map(([tier, model]) => ({ tier, model: model as string }));
  if (specified.length === 0) return { warnings: [] };
  const listCmd = provider.cliCommand(provider.listModelsArgs());
  const catalog = await listProviderModels(agent, provider, exec);
  if (!catalog) {
    return {
      warnings: [`model_tiers were saved without checking: "${listCmd}" could not be run on the member. A model the CLI does not accept fails or falls back at dispatch time.`],
    };
  }
  const ids = new Set(catalog.map(e => e.id));
  const invalid = specified.filter(({ model }) => !ids.has(model));
  if (invalid.length === 0) return { warnings: [] };
  const invalidList = invalid.map(({ tier, model }) => `${tier}="${model}"`).join(', ');
  const availableList = describeAvailableModels(null, catalog).map(m => `  - ${m}`).join('\n');
  return {
    warnings: [
      `The following model_tiers models were not found in "${listCmd}": ${invalidList}\n`
      + `  Available models:\n${availableList}\n`
      + `  Use update_member to correct model_tiers.`,
    ],
  };
}
