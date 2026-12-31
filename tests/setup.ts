import { afterEach, beforeEach, vi } from 'vitest';
// @ts-expect-error -- plain .mjs helper shared with the node --test runners
import { assertNotRealProfile, isolateTestFile } from '../scripts/test-sandbox.mjs';
// @ts-expect-error -- plain .mjs helper shared with the node --test runners
import { beginWriteGuardTest, takeWriteGuardViolations } from '../scripts/test-sandbox-write-guard.mjs';

// Fail fast if this worker would resolve the real user profile (fleet.key,
// ~/.apra-fleet/bin, ~/.apra-fleet/data): see scripts/test-sandbox.mjs.
assertNotRealProfile();

// Test files run in parallel (vitest.config.ts): each file gets its own HOME,
// USERPROFILE, APPDATA, LOCALAPPDATA, XDG dirs, APRA_FLEET_DATA_DIR and sprint
// lock dir inside the run's sandbox, so no two files share registry.json,
// fleet.key, ~/.claude.json or git config. Set here, before the test file
// imports any src module (src/paths.ts reads APRA_FLEET_DATA_DIR at import).
isolateTestFile(process.env);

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

// Global mock: no launch settings file. The real one runs a probe command on
// the member before every Claude launch, which breaks existing mocks'
// call-count expectations. launch-settings*.test.ts unmock it.
vi.mock('../src/services/launch-settings.js', async (original) => ({
  ...await original<typeof import('../src/services/launch-settings.js')>(),
  prepareLaunchSettings: vi.fn().mockResolvedValue({ ok: true, path: undefined, undelivered: [] }),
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
