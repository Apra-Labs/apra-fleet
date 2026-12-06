import { describe, it, expect, beforeEach } from 'vitest';
import type { Agent } from '../src/types.js';
import type { ProviderAdapter } from '../src/providers/provider.js';
import {
  setBudget,
  evaluateBudget,
  recordAndEvaluate,
  recordEstimatedSpend,
  estimatedSpendFor,
  estimateDispatchCost,
  resolveBudgetScope,
  getBudgetConfig,
  _resetBudgetState,
  DEFAULT_WARN_FRACTION,
} from '../src/services/budget-awareness.js';
import { makeTestAgent } from './test-helpers.js';

// Minimal ProviderAdapter stubs -- the budget-awareness surface only touches
// modelTiers() (via getMemberModelPricing on the dollar path) and the optional
// getUsage() capability. Everything else is irrelevant to these unit tests, so
// we cast a small object rather than construct a full adapter.
function providerWithoutUsage(): ProviderAdapter {
  return {
    modelTiers: () => ({ cheap: 'haiku', standard: 'sonnet', premium: 'opus' }),
  } as unknown as ProviderAdapter;
}

function providerWithUsage(getUsage: NonNullable<ProviderAdapter['getUsage']>): ProviderAdapter {
  return {
    modelTiers: () => ({ cheap: 'haiku', standard: 'sonnet', premium: 'opus' }),
    getUsage,
  } as unknown as ProviderAdapter;
}

const SCOPE = 'member-1';

let agent: Agent;

beforeEach(() => {
  _resetBudgetState();
  agent = makeTestAgent({ id: SCOPE, llmProvider: 'claude' });
});

describe('budget-awareness: no budget configured', () => {
  it('evaluateBudget returns undefined for an unconfigured scope (back-compat no-op)', async () => {
    const state = await evaluateBudget({ scope: SCOPE, agent, provider: providerWithoutUsage() });
    expect(state).toBeUndefined();
  });

  it('recordAndEvaluate returns undefined for an unconfigured scope', async () => {
    const state = await recordAndEvaluate({
      scope: SCOPE, agent, provider: providerWithoutUsage(), tier: 'standard',
      usage: { input_tokens: 100, output_tokens: 100 },
    });
    expect(state).toBeUndefined();
  });

  it('resolveBudgetScope prefers the first candidate that has a budget, else undefined', () => {
    expect(resolveBudgetScope([SCOPE, 'workspace-1'])).toBeUndefined();
    setBudget('workspace-1', { limit: 1000, unit: 'tokens' });
    expect(resolveBudgetScope([SCOPE, 'workspace-1'])).toBe('workspace-1');
    setBudget(SCOPE, { limit: 500, unit: 'tokens' });
    expect(resolveBudgetScope([SCOPE, 'workspace-1'])).toBe(SCOPE);
  });

  it('setBudget with a non-positive limit clears the budget', () => {
    setBudget(SCOPE, { limit: 1000, unit: 'tokens' });
    expect(getBudgetConfig(SCOPE)).toBeDefined();
    setBudget(SCOPE, { limit: 0, unit: 'tokens' });
    expect(getBudgetConfig(SCOPE)).toBeUndefined();
  });
});

describe('budget-awareness: warning band (attach block only at/above the band)', () => {
  it('does NOT warn below the band and the block is not surfaced', async () => {
    setBudget(SCOPE, { limit: 1000, unit: 'tokens' }); // default warn 0.8
    recordEstimatedSpend(SCOPE, 700); // 70% < 80%
    const state = await evaluateBudget({ scope: SCOPE, agent, provider: providerWithoutUsage() });
    expect(state).toBeDefined();
    expect(state!.warned).toBe(false);
    expect(state!.block.fraction).toBeCloseTo(0.7);
  });

  it('warns at/above the default 0.8 band and surfaces the structured block', async () => {
    setBudget(SCOPE, { limit: 1000, unit: 'tokens' });
    recordEstimatedSpend(SCOPE, 800); // exactly 80%
    const state = await evaluateBudget({ scope: SCOPE, agent, provider: providerWithoutUsage() });
    expect(state!.warned).toBe(true);
    expect(state!.block).toEqual({
      spent: 800,
      budget: 1000,
      fraction: 0.8,
      scope: SCOPE,
      unit: 'tokens',
      source: 'estimated',
    });
  });

  it('honors a custom warnFraction', async () => {
    setBudget(SCOPE, { limit: 1000, unit: 'tokens', warnFraction: 0.5 });
    recordEstimatedSpend(SCOPE, 500);
    const state = await evaluateBudget({ scope: SCOPE, agent, provider: providerWithoutUsage() });
    expect(state!.warned).toBe(true);
  });

  it('recordAndEvaluate only surfaces a warned block once the band is crossed', async () => {
    setBudget(SCOPE, { limit: 1000, unit: 'tokens' });
    // below band: warned=false
    let state = await recordAndEvaluate({
      scope: SCOPE, agent, provider: providerWithoutUsage(), tier: 'standard',
      usage: { input_tokens: 300, output_tokens: 300 }, // 600 tokens -> 60%
    });
    expect(state!.warned).toBe(false);
    // crosses band on the next dispatch
    state = await recordAndEvaluate({
      scope: SCOPE, agent, provider: providerWithoutUsage(), tier: 'standard',
      usage: { input_tokens: 200, output_tokens: 200 }, // +400 -> 1000 -> 100%
    });
    expect(state!.warned).toBe(true);
    expect(state!.block.spent).toBe(1000);
  });

  it('DEFAULT_WARN_FRACTION is the documented 0.8 band', () => {
    expect(DEFAULT_WARN_FRACTION).toBe(0.8);
  });
});

describe('budget-awareness: hard threshold (exhausted, no spawn signal)', () => {
  it('is not exhausted when no hardFraction is configured (warn-only)', async () => {
    setBudget(SCOPE, { limit: 1000, unit: 'tokens' });
    recordEstimatedSpend(SCOPE, 5000); // way over, but warn-only
    const state = await evaluateBudget({ scope: SCOPE, agent, provider: providerWithoutUsage() });
    expect(state!.warned).toBe(true);
    expect(state!.exhausted).toBe(false);
  });

  it('is exhausted once spent/limit reaches the configured hardFraction', async () => {
    setBudget(SCOPE, { limit: 1000, unit: 'tokens', hardFraction: 1.0 });
    recordEstimatedSpend(SCOPE, 900); // 90% < 100% hard
    let state = await evaluateBudget({ scope: SCOPE, agent, provider: providerWithoutUsage() });
    expect(state!.exhausted).toBe(false);
    recordEstimatedSpend(SCOPE, 100); // now 100%
    state = await evaluateBudget({ scope: SCOPE, agent, provider: providerWithoutUsage() });
    expect(state!.exhausted).toBe(true);
    // the block carried on a budget_exhausted decision reflects the same figures
    expect(state!.block.fraction).toBeCloseTo(1.0);
    expect(state!.block.source).toBe('estimated');
  });
});

describe('budget-awareness: source is provider getUsage() when present, else estimated', () => {
  it('uses the provider getUsage() figure (source: provider) when the capability is present', async () => {
    setBudget(SCOPE, { limit: 1000, unit: 'tokens' });
    // Estimated spend exists but must be IGNORED in favor of the provider read.
    recordEstimatedSpend(SCOPE, 100);
    const provider = providerWithUsage(async () => ({ spent: 850 }));
    const state = await evaluateBudget({ scope: SCOPE, agent, provider });
    expect(state!.block.source).toBe('provider');
    expect(state!.block.spent).toBe(850);
    expect(state!.warned).toBe(true);
  });

  it('falls back to the estimate (source: estimated) when no getUsage() capability exists', async () => {
    setBudget(SCOPE, { limit: 1000, unit: 'tokens' });
    recordEstimatedSpend(SCOPE, 820);
    const state = await evaluateBudget({ scope: SCOPE, agent, provider: providerWithoutUsage() });
    expect(state!.block.source).toBe('estimated');
    expect(state!.block.spent).toBe(820);
  });

  it('falls back to the estimate when getUsage() returns null at runtime', async () => {
    setBudget(SCOPE, { limit: 1000, unit: 'tokens' });
    recordEstimatedSpend(SCOPE, 810);
    const provider = providerWithUsage(async () => null);
    const state = await evaluateBudget({ scope: SCOPE, agent, provider });
    expect(state!.block.source).toBe('estimated');
    expect(state!.block.spent).toBe(810);
  });

  it('falls back to the estimate when getUsage() throws', async () => {
    setBudget(SCOPE, { limit: 1000, unit: 'tokens' });
    recordEstimatedSpend(SCOPE, 830);
    const provider = providerWithUsage(async () => { throw new Error('endpoint unreachable'); });
    const state = await evaluateBudget({ scope: SCOPE, agent, provider });
    expect(state!.block.source).toBe('estimated');
    expect(state!.block.spent).toBe(830);
  });

  it('recordAndEvaluate does NOT self-meter on the provider path (provider owns its accounting)', async () => {
    setBudget(SCOPE, { limit: 1000, unit: 'tokens' });
    const provider = providerWithUsage(async () => ({ spent: 500 }));
    const state = await recordAndEvaluate({
      scope: SCOPE, agent, provider, tier: 'standard',
      usage: { input_tokens: 400, output_tokens: 400 },
    });
    // provider figure wins; the fleet-side estimate was never incremented
    expect(state!.block.source).toBe('provider');
    expect(state!.block.spent).toBe(500);
    expect(estimatedSpendFor(SCOPE)).toBe(0);
  });

  it('recordAndEvaluate self-meters on the estimated path (no getUsage capability)', async () => {
    setBudget(SCOPE, { limit: 10000, unit: 'tokens' });
    await recordAndEvaluate({
      scope: SCOPE, agent, provider: providerWithoutUsage(), tier: 'standard',
      usage: { input_tokens: 400, output_tokens: 400 },
    });
    expect(estimatedSpendFor(SCOPE)).toBe(800);
  });
});

describe('budget-awareness: estimateDispatchCost pricing', () => {
  it('a token budget counts raw input+output tokens', () => {
    const cost = estimateDispatchCost(
      agent, providerWithoutUsage(), 'standard',
      { input_tokens: 1200, output_tokens: 800 }, 'tokens',
    );
    expect(cost).toBe(2000);
  });

  it('a dollar budget prices tokens via getMemberModelPricing for the resolved tier', () => {
    // claude premium = opus (Opus 5.5 list price): promptPrice 4/M, completionPrice 20/M.
    const cost = estimateDispatchCost(
      agent, providerWithoutUsage(), 'premium',
      { input_tokens: 1_000_000, output_tokens: 1_000_000 }, 'dollars',
    );
    expect(cost).toBeCloseTo(4 + 20);
  });

  // A recorded cache-heavy Claude dispatch: cache reads dwarf fresh input.
  const CACHE_USAGE = {
    input_tokens: 2_000,
    output_tokens: 10_000,
    cache_read_input_tokens: 400_000,
    cache_creation_input_tokens: 20_000,
  };

  it('a dollar budget prices cache-read and cache-write tokens at their own rates', () => {
    // claude premium = opus (Opus 5.5). Anthropic list prices ($/1M):
    // prompt 4, completion 20, cache read 0.20 (Opus 5.5's own 0.05x),
    // cache write 8 (the 1-hour TTL the CLI uses, 2x).
    //   input        2_000 * 4    / 1e6 = 0.008
    //   output      10_000 * 20   / 1e6 = 0.2
    //   cache read 400_000 * 0.20 / 1e6 = 0.08
    //   cache write 20_000 * 8    / 1e6 = 0.16
    //   total                            = 0.448
    const cost = estimateDispatchCost(agent, providerWithoutUsage(), 'premium', CACHE_USAGE, 'dollars');
    expect(cost).toBeCloseTo(0.448, 10);
    // The old input+output-only figure (0.208) would undercount it.
    expect(cost).toBeGreaterThan(0.208 + 0.2);
  });

  it('a dollar budget uses the provider-reported cost_usd as-is, never recomputing it', () => {
    const cost = estimateDispatchCost(agent, providerWithoutUsage(), 'premium', { ...CACHE_USAGE, cost_usd: 0.1380048 }, 'dollars');
    expect(cost).toBe(0.1380048);
    // ... even for an unpriceable tier.
    const noneAgent = makeTestAgent({ id: 'm-none-cost', llmProvider: 'none' });
    expect(estimateDispatchCost(noneAgent, providerWithoutUsage(), 'standard', { input_tokens: 1, output_tokens: 1, cost_usd: 0.5 }, 'dollars')).toBe(0.5);
  });

  // Upgrade safety: a token budget keeps meaning input+output. Cache reads
  // re-count the cached prefix every turn (one real session: 58,653 in+out
  // vs 17,966,362 with cache), so counting them would make an existing
  // token budget bind hundreds of times sooner.
  it('a token budget counts input+output only -- never the cache counts or a reported cost', () => {
    const cost = estimateDispatchCost(agent, providerWithoutUsage(), 'standard', { ...CACHE_USAGE, cost_usd: 9 }, 'tokens');
    expect(cost).toBe(2_000 + 10_000);
  });

  it('recordAndEvaluate accumulates the cache-inclusive estimate against a dollar budget', async () => {
    setBudget(SCOPE, { limit: 10, unit: 'dollars' });
    await recordAndEvaluate({ scope: SCOPE, agent, provider: providerWithoutUsage(), tier: 'premium', usage: CACHE_USAGE });
    expect(estimatedSpendFor(SCOPE)).toBeCloseTo(0.448, 10);
  });

  it('recordAndEvaluate accumulates a reported cost_usd against a dollar budget', async () => {
    setBudget(SCOPE, { limit: 10, unit: 'dollars' });
    await recordAndEvaluate({ scope: SCOPE, agent, provider: providerWithoutUsage(), tier: 'premium', usage: { ...CACHE_USAGE, cost_usd: 0.25 } });
    await recordAndEvaluate({ scope: SCOPE, agent, provider: providerWithoutUsage(), tier: 'premium', usage: { ...CACHE_USAGE, cost_usd: 0.5 } });
    expect(estimatedSpendFor(SCOPE)).toBeCloseTo(0.75, 10);
  });

  // Non-Claude providers report no cache fields (agy and opencode parse
  // input/output only; codex/copilot report no usage at all). Absent cache
  // fields must count as 0: a finite figure, the same as pricing in+out.
  for (const provider of ['agy', 'opencode', 'codex', 'copilot'] as const) {
    it(`non-Claude (${provider}) usage without cache fields prices input+output only, no NaN`, () => {
      const m = makeTestAgent({ id: `m-${provider}`, llmProvider: provider });
      const tiers = { agy: 'gemini-4-hydrogen-medium', opencode: 'opencode/north-mini-code-free', codex: 'gpt-5.4', copilot: 'claude-sonnet-4-5' };
      const p = { modelTiers: () => ({ cheap: tiers[provider], standard: tiers[provider], premium: tiers[provider] }) } as unknown as ProviderAdapter;
      const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000 };
      const cost = estimateDispatchCost(m, p, 'standard', usage, 'dollars');
      expect(Number.isFinite(cost)).toBe(true);
      const withZeroCache = estimateDispatchCost(m, p, 'standard', { ...usage, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, 'dollars');
      expect(cost).toBe(withZeroCache);
      const expected = { agy: 0.10 + 0.40, opencode: 0, codex: 5 + 15, copilot: 3 + 15 }[provider];
      expect(cost).toBeCloseTo(expected, 10);
      expect(estimateDispatchCost(m, p, 'standard', usage, 'tokens')).toBe(2_000_000);
    });
  }

  it('prices the model that actually ran when one is given, not the tier model', () => {
    const m = makeTestAgent({ id: 'm-agy-fallback', llmProvider: 'agy', modelTiers: { standard: 'stale-model' } });
    const p = { modelTiers: () => ({ cheap: 'x', standard: 'x', premium: 'x' }) } as unknown as ProviderAdapter;
    const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000 };
    expect(estimateDispatchCost(m, p, 'standard', usage, 'dollars')).toBe(0);
    expect(estimateDispatchCost(m, p, 'standard', usage, 'dollars', 'gemini-4-neon-high')).toBeCloseTo(0.35 + 1.05, 10);
  });

  it('an unpriceable tier contributes 0 rather than a fabricated cost', () => {
    const noneAgent = makeTestAgent({ id: 'm-none', llmProvider: 'none' });
    const cost = estimateDispatchCost(
      noneAgent, providerWithoutUsage(), 'standard',
      { input_tokens: 1_000_000, output_tokens: 1_000_000 }, 'dollars',
    );
    expect(cost).toBe(0);
  });
});
