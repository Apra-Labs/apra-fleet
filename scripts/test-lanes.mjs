// Test lanes: the one place that decides which test files a run selects.
//
//   core (default)  every pull request and merge-queue run (CI: Linux and
//                   Windows; macOS runs after the merge, in the full lane).
//   full            every push to main, a release tag, and workflow_dispatch:
//                   every test file, on every OS (macOS on Intel), plus the
//                   nightly Apple silicon run (macos-arm-nightly.yml).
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
//     git or a real repo (the beads data-loss guards among them), except
//     SE_REAL_KEPT_IN_CORE.
//   - FULL_LANE_EXTRA_SUITES: the real-bd concurrent sprint launch topology
//     run (Linux).
// and, off Linux, UBUNTU_ONLY_IN_CORE_VITEST: an explicit, reviewed list of
// OS-agnostic, non-security KB, memory-contract and code-index files. Every
// other file runs on every OS in both lanes.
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
    // Not in regression.yml yet: run it by hand with the variable set.
    { file: 'tests/knowledge/kb-repo-folder-real-gitnexus.test.ts', env: 'APRA_RUN_REAL_GITNEXUS' },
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
    // Real bd on a throwaway database: each backlog command started while the supervisor's export runs.
    'tests/integration/backlog-export-lock-wait.test.ts',
    'tests/sandbox-deploy.test.ts',
    'tests/run-all-tests-timeout.test.ts',
    'tests/supervisor-liveness-e2e.test.ts',
    'tests/dispatch-client-disconnect.test.ts',
    'tests/event-loop-watchdog.test.ts',
    'tests/execute-prompt-max-total-real-timers.test.ts',
    'tests/session-stats.test.ts',
    'tests/hub-service/file-transfer-e2e.test.ts',
];

/**
 * Core lane runs these on Linux only; the full lane runs them on every OS.
 * Every other test file is in the core lane of every OS, so a new file is safe
 * by default. Only clearly OS-independent, non-security files belong here: each
 * was reviewed, and its reason says what it tests. None of them tests auth,
 * tokens or secrets, permissions or grants, shell quoting or escaping,
 * install or hooks, scope or isolation (member, repo, tenant), path shape
 * (absolute, relative, traversal), or
 * Windows-specific behaviour, and none touches files outside its temp
 * sqlite DB. tests/test-lanes.test.ts fails an entry whose code or test
 * titles show any of that (UBUNTU_ONLY_CODE_DISQUALIFIER,
 * UBUNTU_ONLY_WINDOWS_MENTION, UBUNTU_ONLY_TITLE_DISQUALIFIER).
 */
export const UBUNTU_ONLY_IN_CORE_VITEST = [
    { file: 'tests/knowledge/embedding-notice.test.ts', reason: 'maps embedder states to notice text; pure function' },
    { file: 'tests/knowledge/http-provider-connection-codes.test.ts', reason: 'maps socket error codes to typed KB errors; no auth, no fs' },
    { file: 'tests/knowledge/kb-capture-gate.test.ts', reason: 'confidence clamp on capture; sqlite logic only' },
    { file: 'tests/knowledge/kb-capture.test.ts', reason: 'capture add/update/none decisions; sqlite logic only' },
    { file: 'tests/knowledge/kb-confidence-default.test.ts', reason: 'default confidence filter on query/list/prime; sqlite logic only' },
    { file: 'tests/knowledge/kb-decay.test.ts', reason: 'confidence decay by last access; sqlite logic only' },
    { file: 'tests/knowledge/kb-directives-cli.test.ts', reason: 'directives CLI list/approve output; sqlite logic only' },
    { file: 'tests/knowledge/kb-embedder-startup-load.test.ts', reason: 'background embedder load and retry timing; in-process stub model' },
    { file: 'tests/knowledge/kb-feedback.test.ts', reason: 'feedback flags and notes on an entry; sqlite logic only' },
    { file: 'tests/knowledge/kb-flagged.test.ts', reason: 'flagged_only query filter; sqlite logic only' },
    { file: 'tests/knowledge/kb-promote.test.ts', reason: 'confidence promotion steps; sqlite logic only' },
    { file: 'tests/knowledge/kb-provenance.test.ts', reason: 'author stamping from the role hint; sqlite logic only' },
    { file: 'tests/knowledge/kb-query-hybrid-integration.test.ts', reason: 'hybrid keyword plus vector ranking; sqlite logic only' },
    { file: 'tests/knowledge/kb-query-trust-filter.test.ts', reason: 'confidence and dispute query filters; sqlite logic only' },
    { file: 'tests/knowledge/kb-recall-eval.test.ts', reason: 'recall@5 and MRR over a fixed eval set; ranking only' },
    { file: 'tests/knowledge/kb-request-timeout-e2e.test.ts', reason: 'client request timeout against a slow local test server; no auth, no fs' },
    { file: 'tests/knowledge/kb-semantic-floor.test.ts', reason: 'per-model similarity floor on query results; ranking only' },
    { file: 'tests/knowledge/kb-supersede.test.ts', reason: 'capture never supersedes implicitly; sqlite logic only' },
    { file: 'tests/knowledge/kb-touch.test.ts', reason: 'use_count and last_accessed telemetry; sqlite logic only' },
    { file: 'tests/knowledge/kb-vector-store.test.ts', reason: 'chunking and vector scoring; pure logic' },
    { file: 'tests/knowledge/require-sqlite-project.test.ts', reason: 'provider type guard; pure logic' },
    { file: 'tests/memory-contract-fixture-volatility.test.ts', reason: 'normalizes volatile ids in contract fixtures; pure logic' },
    { file: 'tests/memory-contract-openapi-yaml-parse.test.ts', reason: 'contract openapi.yaml parses and round-trips; schema only' },
    { file: 'tests/memory-contract-postprocess-2020-12.test.ts', reason: 'JSON Schema 2020-12 $ref rewriting; schema only' },
    { file: 'tests/memory-contract-response-envelope.test.ts', reason: 'tool response envelope schema validation; schema only' },
];

/**
 * vitest files that never run alongside another file. vitest runs every other
 * file in parallel, each with its own HOME and fleet data dir (tests/setup.ts);
 * these share something per-file isolation cannot separate, or time a
 * real-time deadline that CPU contention breaks. They run one at a time, after
 * the parallel files (vitest.config.ts, project "serial").
 * tests/test-lanes.test.ts fails an entry that matches no file.
 */
export const SERIAL_VITEST = [
    { file: 'tests/undici-pack-install.test.ts', reason: 'each runs a real npm install of ~230 packages; after the parallel-files change the two ran at once on windows-2022 and the undici install hit its 5 min cap (ETIMEDOUT)' },
    { file: 'tests/integration/stripped-pack-install.test.ts', reason: 'each runs a real npm install of ~230 packages; after the parallel-files change the two ran at once on windows-2022 and the undici install hit its 5 min cap (ETIMEDOUT)' },
    { file: 'tests/integ-test-playbook-reset-portclean.test.ts', reason: 'kills whatever listens on the literal port 3001' },
    { file: 'tests/regression-playbook-port3001-guard.test.ts', reason: 'kills whatever listens on the literal port 3001' },
    { file: 'tests/regression-playbook-sandbox-lifecycle.test.ts', reason: 'kills whatever listens on the literal port 18700' },
    { file: 'tests/auth-socket.test.ts', reason: 'real auth socket: the Windows pipe name is per user, the same in every worker' },
    { file: 'tests/auth-socket-oob-refusal.test.ts', reason: 'real auth socket: the Windows pipe name is per user, the same in every worker' },
    { file: 'tests/credential-event.test.ts', reason: 'real auth socket: the Windows pipe name is per user, the same in every worker' },
    { file: 'tests/msys-tmp-mapping.test.ts', reason: 'copies all of Git usr/bin in a beforeAll, like msys-leak-guard, whose copy took over 10 s under parallel load on Windows' },
    { file: 'tests/msys-leak-guard.test.ts', reason: 'copies all of Git usr/bin in a beforeAll; under parallel load on Windows that copy took over 10 s' },
    { file: 'tests/strategy-gitbash-local-exec.test.ts', reason: 'kills a Git Bash loop by process tree; under parallel load an MSYS fork child escaped the kill and outlived the run' },
    { file: 'tests/knowledge/embedder.test.ts', reason: 'a 150 ms real-time watchdog on a CPU-bound worker thread; CPU contention from parallel files trips it' },
    { file: 'tests/knowledge/embedding-profiles-store.test.ts', reason: 'the model store renames its staging dir right after hashing the files in it; on Windows under parallel load that rename failed (likely a hash read handle not yet closed)' },
    { file: 'tests/knowledge/kb-model-download-network.test.ts', reason: 'the model store renames its staging dir right after hashing the files in it; on Windows under parallel load that rename failed (likely a hash read handle not yet closed)' },
    { file: 'tests/knowledge/kb-model-release-assets-script.test.ts', reason: 'the model store renames its staging dir right after hashing the files in it; on Windows under parallel load that rename failed (likely a hash read handle not yet closed)' },
    { file: 'tests/knowledge/kb-model-release-fallback-network.test.ts', reason: 'the model store renames its staging dir right after hashing the files in it; on Windows under parallel load that rename failed (likely a hash read handle not yet closed)' },
    { file: 'tests/knowledge/kb-model-release-source.test.ts', reason: 'the model store renames its staging dir right after hashing the files in it; on Windows under parallel load that rename failed (likely a hash read handle not yet closed)' },
    { file: 'tests/knowledge/kb-model-store-diagnostics.test.ts', reason: 'the model store renames its staging dir right after hashing the files in it; on Windows under parallel load that rename failed (likely a hash read handle not yet closed)' },
    { file: 'tests/knowledge/kb-model-store-download.test.ts', reason: 'the model store renames its staging dir right after hashing the files in it; on Windows under parallel load that rename failed (likely a hash read handle not yet closed)' },
];

/** The serial vitest files (SERIAL_VITEST). */
export function serialVitestFiles() {
    return SERIAL_VITEST.map((e) => e.file);
}

/**
 * vitest worker count: APRA_TEST_MAX_WORKERS (a positive integer) when set,
 * else undefined (vitest's default: available cores minus one). Throws on a
 * malformed value instead of guessing.
 */
export function resolveMaxWorkers(env = process.env) {
    const raw = env.APRA_TEST_MAX_WORKERS;
    if (raw === undefined || raw === '') return undefined;
    if (!/^[1-9][0-9]*$/.test(raw)) {
        throw new Error(`APRA_TEST_MAX_WORKERS must be a positive integer; got ${JSON.stringify(raw)}`);
    }
    return Number(raw);
}

export const UBUNTU_ONLY_CODE_DISQUALIFIER = /GIT_HEAVY_TIMEOUT_MS|token_encrypted|encryptPassword|\bsecret|"token"|authorization|bearer|isAbsolute|process\.platform|win32|\bshell\b|kb_maintainer|\bgrant/i;
/** Case-sensitive: a file that mentions Windows (comments included) handles it somewhere. */
export const UBUNTU_ONLY_WINDOWS_MENTION = /\bWindows\b/;
export const UBUNTU_ONLY_TITLE_DISQUALIFIER = /bearer|authoriz|grant|secret|password|encrypt|decrypt|credential|shell|inject|escap|quot(e|ing)|traversal|absolute|outside the repo|win32|windows|install|hook|chmod|permission|redact|forg|\b40[13]\b|integrity|checksum|sha256|never the file content|isolat|cross-(tenant|repo|project)|tenant|\bscop(e|ing)|member session|\bMEMBER\b|not visible from|per repo|across repos/i;

/** apra-fleet-se discovery glob, relative to the package root. */
export const SE_TEST_GLOB = 'test/*.test.mjs';

/** apra-fleet-se basenames ending in one of these (before .test.mjs) run in the full lane only. */
export const FULL_ONLY_SE_SUFFIXES = ['-real-bd', '-real-git', '-real-repo'];

/**
 * Real-repo apra-fleet-se files the core lane still runs on every OS: cheap
 * (no bd, no network), and they carry a shell-quoting check.
 */
export const SE_REAL_KEPT_IN_CORE = [
    'test/retry-salvage-real-repo.test.mjs', // every emitted git command is shell-neutral; ~20 s on Windows
];

/**
 * node --test glob(s) for apra-fleet-se in `lane`. A pattern, not a file
 * list: the command line stays short however many files there are.
 */
export function seTestGlobs(lane) {
    if (lane === 'full') return [SE_TEST_GLOB];
    return [`test/!(${FULL_ONLY_SE_SUFFIXES.map((s) => `*${s}`).join('|')}).test.mjs`, ...SE_REAL_KEPT_IN_CORE];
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

/** The vitest files the core lane runs on Linux only. */
export function linuxOnlyInCoreFiles() {
    return UBUNTU_ONLY_IN_CORE_VITEST.map((e) => e.file);
}

/**
 * Files vitest must exclude for `lane` on `platform` (paths relative to
 * `root`), beyond the env-gated regression set.
 */
export function vitestLaneExcludes({ lane, platform = process.platform, root }) {
    if (lane === 'full') return [];
    return [
        ...FULL_ONLY_VITEST,
        ...(platform === 'linux' ? [] : linuxOnlyInCoreFiles()),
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
