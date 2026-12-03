// Timeout for tests/knowledge suites and hooks that spawn git. vitest's 5s
// test default (10s for hooks) is too tight on Windows CI, where a git
// init/clone/commit sequence can take many seconds. A describe-level timeout
// does NOT cover beforeEach/beforeAll/afterEach/afterAll, so hooks pass this
// as their own third argument. tests/knowledge-git-timeout-lint.test.ts
// enforces the use of this constant.
export const GIT_HEAVY_TIMEOUT_MS = 30_000;
