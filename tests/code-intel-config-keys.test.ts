import { describe, it, expect } from 'vitest';
import { CODE_INTEL_PROVIDER_KEYS } from '../src/cli/code-intel-config.js';
import { PROVIDERS } from '../src/tools/code-intelligence.js';

// install keeps only a provider value in CODE_INTEL_PROVIDER_KEYS and resets
// any other to gitnexus, so the list must name exactly the registered providers.
describe('code-intel provider keys install accepts', () => {
  it('match the PROVIDERS registry', () => {
    expect([...CODE_INTEL_PROVIDER_KEYS].sort()).toEqual(Object.keys(PROVIDERS).sort());
  });
});
