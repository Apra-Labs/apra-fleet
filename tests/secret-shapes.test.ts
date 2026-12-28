import { describe, expect, it } from 'vitest';
import { redactTokenShapes } from '../src/utils/redact-known-secrets.js';
import { findSecret, hideSecrets } from '../packages/apra-fleet-se/pr-reviewer/service/publish.mjs';

// Built from pieces, so that no scanner takes this file for a leak.
const x = 'a1B2'.repeat(9);
const SAMPLES = [
  `ghp_${x}`, `github_pat_${x}`, `glpat-${x.slice(0, 16)}`, `sk-${x}`, `AKIA${'A1'.repeat(8)}`, `ASIA${'A1'.repeat(8)}`,
  `xoxb-${x}`, `ATATT${x}`, `eyJ${x}.${x}.${x}`, `-----BEGIN ${'PRIVATE'} KEY-----`, `Bearer ${x}`,
  `https://user:${'pw'}@host/path`, `sk_${'live'}_${x}`, `rk_${'live'}_${x}`, `pk_${'test'}_${x}`,
];

describe('the public PR review and the fleet server know the same secret shapes', () => {
  it.each(SAMPLES.map(s => [s.slice(0, 10), s]))('%s', (_name, secret) => {
    expect(redactTokenShapes(secret)).not.toBe(secret);
    expect(findSecret(`see ${secret} here`)).toBe(true);
    expect(findSecret(hideSecrets(`see ${secret} here`))).toBe(false);
  });
});
