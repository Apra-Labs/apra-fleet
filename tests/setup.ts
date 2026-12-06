import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, inject, vi } from 'vitest';
// @ts-expect-error -- plain .mjs helper shared with the node --test runners
import { assertNotRealProfile } from '../scripts/test-sandbox.mjs';
// @ts-expect-error -- plain .mjs helper shared with the node --test runners
import { beginWriteGuardTest, takeWriteGuardViolations } from '../scripts/test-sandbox-write-guard.mjs';

// Fail fast if this worker would resolve the real user profile (fleet.key,
// ~/.apra-fleet/bin, ~/.apra-fleet/data): see scripts/test-sandbox.mjs.
assertNotRealProfile();

// A write into the real checkout's git dir or the real profile was refused by
// the preloaded guard. Product code may have caught that error, so fail the test
// that made it, or whose child process did (scripts/test-sandbox-write-guard.mjs).
beforeEach(() => beginWriteGuardTest());
afterEach(() => {
  const violations: string[] = takeWriteGuardViolations();
  if (violations.length > 0) {
    throw new Error(`[test-sandbox] this test wrote outside its sandbox:\n${violations.join('\n')}`);
  }
});

// Global mock: preflightCheck always passes in tests.
// The real preflightCheck hits strategy.testConnection + execCommand on every
// non-local dispatch, which breaks existing mocks' call-count expectations.
// preflight-check.test.ts uses vi.unmock to test the real implementation.
vi.mock('../src/services/preflight-check.js', () => ({
  preflightCheck: vi.fn().mockResolvedValue({ ok: true, connectivity: true, authValid: true, latencyMs: 1 }),
  invalidatePreflightCache: vi.fn(),
  clearPreflightCache: vi.fn(),
}));

// Global mock: the code_* pre-flight's self-heal never spawns a real
// `npx gitnexus analyze` in tests -- every not-ready index reads as "build
// started". code-reindex-tools.test.ts uses vi.unmock to drive the real
// scheduler against a fake npx.
vi.mock('../src/tools/code-index-heal.js', () => ({
  scheduleIndexBuild: vi.fn(() => ({ started: true })),
}));

process.env.NODE_ENV = 'test';
// No test may download or load a KB embedding model: the process embedder is
// not attached to KB providers. Tests that need vectors attach fakes.
process.env.APRA_FLEET_KB_EMBED = 'off';
// The GitHub release model source (tried before the hub for built-in models)
// is off for the suite so no test reaches github.com; tests of that source set
// releaseBaseUrl or this variable to a local server.
process.env.APRA_FLEET_MODEL_RELEASE_URL = 'off';
// install's post-start /health wait: off unless a test opts in
// (_setServiceHealthWaitOverride) -- no test may wait on a real server.
process.env.APRA_FLEET_INSTALL_HEALTH_TIMEOUT_MS ??= '0';
// apra-fleet-2xs.9: unique-per-run directory computed once in tests/global-setup.ts
// and handed to every worker via provide/inject, so concurrent `vitest run`
// invocations never share (and corrupt) the same registry.json. Falls back to the
// old fixed path only if globalSetup somehow did not run (e.g. a future ad hoc
// vitest invocation that omits globalSetup).
process.env.APRA_FLEET_DATA_DIR =
  inject('APRA_FLEET_TEST_DATA_DIR') ?? path.join(os.tmpdir(), 'apra-fleet-test-data');
