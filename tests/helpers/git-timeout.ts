// Timeout for tests/knowledge suites and hooks that spawn git: on Windows CI a
// git init/clone/commit sequence can take many seconds. Stated per suite, so it
// holds whatever vitest.config.ts sets. A describe-level timeout
// does NOT cover beforeEach/beforeAll/afterEach/afterAll, so hooks pass this
// as their own third argument. tests/knowledge-git-timeout-lint.test.ts
// enforces the use of this constant.
export const GIT_HEAVY_TIMEOUT_MS = 30_000;
