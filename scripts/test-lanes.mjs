// Test lanes: the one place that decides which test files a run selects.
//
//   core (default)  every pull request and merge-queue run.
//   full            every push to main, a release tag, and workflow_dispatch:
//                   every test file, on every OS.
//
// Select with APRA_TEST_LANE=core|full (any other value fails loudly). Read by
// vitest.config.ts, scripts/run-all-tests.mjs and
// packages/apra-fleet-se/scripts/run-tests.mjs; tests/test-lanes.test.ts fails
// if a test file belongs to no lane or an entry below matches no file.
//
// The core lane leaves out, and only the full lane runs:
//   - FULL_ONLY_VITEST: slow end-to-end files with unit-level coverage
//     elsewhere (real timers, spawned servers, the runner's own kill tests).
//   - FULL_ONLY_SE_SUFFIXES: apra-fleet-se files that drive real bd, dolt,
//     git or a real repo (the beads data-loss guards among them).
//   - FULL_LANE_EXTRA_SUITES: the real-bd concurrent sprint launch topology
//     run (Linux).
// and, off Linux, LINUX_ONLY_IN_CORE_VITEST: OS-agnostic KB, memory-contract
// and code-index logic. Credential, auth, permission, scoping, quoting,
// install, security and Windows files among them (KEEP_ON_EVERY_OS_VITEST)
// run on every OS in both lanes.
//
// Env-gated files (REGRESSION_ONLY_VITEST) run only when their variable is
// set, in .github/workflows/regression.yml; lanes never select them.

import fs from 'node:fs';
import path from 'node:path';

export const LANES = ['core', 'full'];

/** The lane in force; throws on an unknown value instead of guessing. */
export function resolveLane(env = process.env) {
    const raw = env.APRA_TEST_LANE;
    if (raw === undefined || raw === '') return 'core';
    if (!LANES.includes(raw)) {
        throw new Error(`APRA_TEST_LANE must be one of ${LANES.join(', ')}; got ${JSON.stringify(raw)}`);
    }
    return raw;
}

/** vitest discovery globs (vitest.config.ts `include`). */
export const VITEST_INCLUDE = ['tests/**/*.test.ts', 'packages/*/tests/**/*.test.ts'];

/** Opt-in files: never in a lane, run by regression.yml with the named variable set. */
export const REGRESSION_ONLY_VITEST = [
    { file: 'tests/undici-pack-install.test.ts', env: 'APRA_RUN_PACK_INSTALL' },
    { file: 'tests/integration/stripped-pack-install.test.ts', env: 'APRA_RUN_PACK_INSTALL' },
    { file: 'tests/code-index-corrupt-real-gitnexus.test.ts', env: 'APRA_RUN_REAL_GITNEXUS' },
];

/**
 * Test-named files no lane runs by design: fixtures other tests drive, and
 * apra-fleet-se's manual regression lane (`npm run test:slow`).
 */
export const NOT_RUN_BY_NPM_TEST = [
    'tests/fixtures/**',
    'packages/apra-fleet-se/test/slow/**',
    'packages/apra-fleet-se/test/fixtures/**',
];

/** Full lane only, on every OS. */
export const FULL_ONLY_VITEST = [
    'tests/sandbox-deploy.test.ts',
    'tests/run-all-tests-timeout.test.ts',
    'tests/supervisor-liveness-e2e.test.ts',
    'tests/dispatch-client-disconnect.test.ts',
    'tests/event-loop-watchdog.test.ts',
    'tests/execute-prompt-max-total-real-timers.test.ts',
    'tests/session-stats.test.ts',
    'tests/hub-service/file-transfer-e2e.test.ts',
];

/** Core lane runs these on Linux only; the full lane runs them on every OS. */
export const LINUX_ONLY_IN_CORE_VITEST = [
    'tests/knowledge/**/*.test.ts',
    'tests/memory-contract-*.test.ts',
    'tests/code-index-*.test.ts',
    'tests/agy-project.test.ts',
];

/**
 * Files matched by LINUX_ONLY_IN_CORE_VITEST that still run on every OS in
 * the core lane: they test credentials, tokens and auth, permissions and
 * scoping, quoting and shell escaping, hook or driver install, path
 * traversal, forged identity, or Windows-specific behaviour. An explicit
 * list: tests/test-lanes.test.ts fails on a Linux-only file whose name or
 * test titles look like one of those and that is not listed here, so a new
 * one gets a decision instead of silently going Linux-only.
 */
export const KEEP_ON_EVERY_OS_VITEST = [
    'tests/agy-project.test.ts',
    'tests/knowledge/bible-blob-id.test.ts',
    'tests/knowledge/http-provider-repository-headers.test.ts',
    'tests/knowledge/kb-bible-merge-driver.test.ts',
    'tests/knowledge/kb-bible-withdrawals.test.ts',
    'tests/knowledge/kb-config.test.ts',
    'tests/knowledge/kb-demote.test.ts',
    'tests/knowledge/kb-directive-gate.test.ts',
    'tests/knowledge/kb-http-error-mapping.test.ts',
    'tests/knowledge/kb-http-live-secret.test.ts',
    'tests/knowledge/kb-http-named-secret.test.ts',
    'tests/knowledge/kb-http-secret-policy.test.ts',
    'tests/knowledge/kb-http-secret-repository-headers.test.ts',
    'tests/knowledge/kb-keyword-index-upgrade.test.ts',
    'tests/knowledge/kb-live-secret-e2e.test.ts',
    'tests/knowledge/kb-member-own-scope-http.test.ts',
    'tests/knowledge/kb-member-own-scope.test.ts',
    'tests/knowledge/kb-member-read-scope-wording.test.ts',
    'tests/knowledge/kb-named-credential-live-e2e.test.ts',
    'tests/knowledge/kb-no-scope-params.test.ts',
    'tests/knowledge/kb-promote-http.test.ts',
    'tests/knowledge/kb-providers-http-selection.test.ts',
    'tests/knowledge/kb-providers-repository-headers.test.ts',
    'tests/knowledge/kb-remote-member-bible-view-win.test.ts',
    'tests/knowledge/kb-remote-member-bible-view.test.ts',
    'tests/knowledge/kb-remote-scope.test.ts',
    'tests/knowledge/kb-serve-http-refusal-pinned.test.ts',
    'tests/knowledge/kb-server-token-file.test.ts',
    'tests/knowledge/kb-server.test.ts',
    'tests/knowledge/kb-service.test.ts',
    'tests/knowledge/kb-setup-hook-outside-tree.test.ts',
    'tests/knowledge/kb-setup-secret-ref.test.ts',
    'tests/knowledge/kb-setup-tool-profile.test.ts',
    'tests/knowledge/kb-setup-worktree.test.ts',
    'tests/knowledge/kb-setup.test.ts',
    'tests/knowledge/kb-sqlite-stock-and-http-guard.test.ts',
    'tests/knowledge/kb-token-and-learning.test.ts',
    'tests/knowledge/kb-user-directive.test.ts',
    'tests/knowledge/live-secret-runner-e2e.test.ts',
    'tests/knowledge/live-secret-runner.test.ts',
    'tests/knowledge/live-secret-windows-launch.test.ts',
    'tests/knowledge/repository-header.test.ts',
    'tests/memory-contract-bible-format.test.ts',
    'tests/memory-contract-fixture-sanitation.test.ts',
];

/**
 * What the keep-list check looks for in a Linux-only file's name and test
 * titles. A match must be either listed in KEEP_ON_EVERY_OS_VITEST or
 * reviewed into SECURITY_LOOKALIKES_LINUX_ONLY.
 */
export const SECURITY_SIGNAL = /secret|credential|password|token_encrypted|encrypt|\b40[13]\b|unauthori|authoriz|bearer|inject|shell|escap|quot(e|ing)\b|hook|install|permission|chmod|traversal|sanitiz|redact|forge|windows|win32/i;

/**
 * Linux-only files that match SECURITY_SIGNAL but were reviewed and test
 * OS-agnostic logic only (e.g. search-token normalization, or "refuses" an
 * invalid KB state rather than an untrusted input).
 */
export const SECURITY_LOOKALIKES_LINUX_ONLY = [
    'tests/knowledge/bible-merge-parity.test.ts', // non-ASCII escaping in the export format
    'tests/knowledge/embedder.test.ts', // "installed" embedding model
    'tests/knowledge/embedding-profiles.test.ts', // "quoting" a config file in a warning
    'tests/knowledge/kb-capabilities-http.test.ts', // 403 -> unsupported-route error mapping
    'tests/knowledge/kb-fts-orjoin.test.ts', // full-text search term sanitizing (sqlite, OS-agnostic)
    'tests/knowledge/kb-normalize.test.ts', // path and text normalization strings
    'tests/knowledge/kb-remote-url-forwarding.test.ts', // "injects no default"
    'tests/knowledge/kb-request-timeout.test.ts', // "a fresh install" of KB config
];

/** apra-fleet-se discovery glob, relative to the package root. */
export const SE_TEST_GLOB = 'test/*.test.mjs';

/** apra-fleet-se basenames ending in one of these (before .test.mjs) run in the full lane only. */
export const FULL_ONLY_SE_SUFFIXES = ['-real-bd', '-real-git', '-real-repo'];

/**
 * node --test glob(s) for apra-fleet-se in `lane`. A pattern, not a file
 * list: the command line stays short however many files there are.
 */
export function seTestGlobs(lane) {
    if (lane === 'full') return [SE_TEST_GLOB];
    return [`test/!(${FULL_ONLY_SE_SUFFIXES.map((s) => `*${s}`).join('|')}).test.mjs`];
}

/** Extra suites the full lane adds to scripts/run-all-tests.mjs, per platform. */
export function fullLaneExtraSuites(platform = process.platform) {
    if (platform !== 'linux') return [];
    // Real-bd coverage for the topology subtests that no-op in the default
    // replay mode.
    return [{
        name: 'apra-fleet-se-real-bd-topology',
        cmd: 'node',
        args: ['packages/apra-fleet-se/scripts/run-tests.mjs', 'real', 'test/f34-concurrent-launch-engagement-integration.test.mjs'],
    }];
}

function toPosix(p) {
    return p.split(path.sep).join('/');
}

function globFiles(patterns, root) {
    const out = new Set();
    for (const pattern of patterns) {
        for (const f of fs.globSync(pattern, { cwd: root })) {
            if (!toPosix(f).includes('node_modules/')) out.add(toPosix(f));
        }
    }
    return [...out].sort();
}

/** Every vitest file the include globs discover. */
export function allVitestFiles(root) {
    return globFiles(VITEST_INCLUDE, root);
}

/** The Linux-only-in-core vitest files, after KEEP_ON_EVERY_OS_VITEST and the regression set. */
export function linuxOnlyInCoreFiles(root) {
    const regression = new Set(REGRESSION_ONLY_VITEST.map((r) => r.file));
    return globFiles(LINUX_ONLY_IN_CORE_VITEST, root)
        .filter((f) => !regression.has(f))
        .filter((f) => !KEEP_ON_EVERY_OS_VITEST.includes(f));
}

/**
 * Files vitest must exclude for `lane` on `platform` (paths relative to
 * `root`), beyond the env-gated regression set.
 */
export function vitestLaneExcludes({ lane, platform = process.platform, root }) {
    if (lane === 'full') return [];
    return [
        ...FULL_ONLY_VITEST,
        ...(platform === 'linux' ? [] : linuxOnlyInCoreFiles(root)),
    ];
}

/** Regression-only files whose variable is not set to '1'. */
export function regressionExcludes(env = process.env) {
    return REGRESSION_ONLY_VITEST.filter((r) => env[r.env] !== '1').map((r) => r.file);
}

/** apra-fleet-se files `lane` selects (relative to the package root). */
export function seFilesForLane(lane, seRoot) {
    return globFiles(seTestGlobs(lane), seRoot);
}

/**
 * Parses APRA_TEST_SHARD ("i/n", 1 <= i <= n). Unset -> null. Throws on a
 * malformed value.
 */
export function resolveShard(env = process.env) {
    const raw = env.APRA_TEST_SHARD;
    if (raw === undefined || raw === '') return null;
    const m = /^(\d+)\/(\d+)$/.exec(raw);
    const index = m ? Number(m[1]) : NaN;
    const count = m ? Number(m[2]) : NaN;
    if (!m || count < 1 || index < 1 || index > count) {
        throw new Error(`APRA_TEST_SHARD must be "i/n" with 1 <= i <= n; got ${JSON.stringify(raw)}`);
    }
    return { index, count };
}

/**
 * The suites shard `shard` runs. vitest is split by file across every shard;
 * the other suites are whole: the first (the largest, apra-fleet-se) and the
 * full-lane extras go to shard 1, the rest round-robin over shards 2..n (all
 * on shard 1 when n is 1).
 */
export function suitesForShard(suites, shard) {
    if (!shard) return suites;
    const out = [];
    let other = 0;
    for (const suite of suites) {
        if (suite.name === 'vitest') {
            out.push({ ...suite, args: [...suite.args, `--shard=${shard.index}/${shard.count}`] });
            continue;
        }
        let target;
        if (shard.count === 1 || suite.shardOne) {
            target = 1;
        } else {
            target = 2 + (other % (shard.count - 1));
            other++;
        }
        if (target === shard.index) out.push(suite);
    }
    return out;
}
