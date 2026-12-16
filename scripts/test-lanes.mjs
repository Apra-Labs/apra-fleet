// Test lanes: the one place that decides which test files a run selects.
//
//   core (default)  every pull request and merge-queue run.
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
// OS-agnostic, non-security KB, memory-contract and code-index files; and,
// on macOS only, MACOS_SKIP_IN_CORE_VITEST: a reviewed list of pure-logic
// files that cannot behave differently on macOS than on Linux. Every other
// file runs on every OS in both lanes.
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

/**
 * Core lane runs these on Linux only; the full lane runs them on every OS.
 * Every other test file runs on all 3 OS per PR, so a new file is safe by
 * default. Only clearly OS-independent, non-security files belong here: each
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

export const UBUNTU_ONLY_CODE_DISQUALIFIER = /GIT_HEAVY_TIMEOUT_MS|token_encrypted|encryptPassword|\bsecret|"token"|authorization|bearer|isAbsolute|process\.platform|win32|\bshell\b|kb_maintainer|\bgrant/i;
/** Case-sensitive: a file that mentions Windows (comments included) handles it somewhere. */
export const UBUNTU_ONLY_WINDOWS_MENTION = /\bWindows\b/;
export const UBUNTU_ONLY_TITLE_DISQUALIFIER = /bearer|authoriz|grant|secret|password|encrypt|decrypt|credential|shell|inject|escap|quot(e|ing)|traversal|absolute|outside the repo|win32|windows|install|hook|chmod|permission|redact|forg|\b40[13]\b|integrity|checksum|sha256|never the file content|isolat|cross-(tenant|repo|project)|tenant|\bscop(e|ing)|member session|\bMEMBER\b|not visible from|per repo|across repos/i;

/**
 * Core lane skips these on macOS only: they run per PR on Linux and Windows,
 * and on macOS in the full lane. Only files where macOS cannot plausibly
 * differ from Linux belong here: pure logic, in-memory state or parsing,
 * with no fs, process, shell, network, platform, native-module, security or
 * timezone dependency in the test or in any module it loads un-mocked. Each
 * was read; its reason says what it tests. tests/test-lanes.test.ts fails an
 * entry whose test file matches MACOS_SKIP_TEST_DISQUALIFIER, or whose test
 * file or any relative import it loads (followed transitively, skipping
 * vi.mock'd modules) matches MACOS_SKIP_CODE_DISQUALIFIER.
 */
export const MACOS_SKIP_IN_CORE_VITEST = [
    { file: 'tests/pending-responses.test.ts', reason: 'in-memory msgid wait map with setTimeout expiry; no I/O' },
    { file: 'tests/respond-to-message.test.ts', reason: 'reply_to lookup against the in-memory pending map; no I/O' },
    { file: 'tests/relay-request.test.ts', reason: 'relay correlation map and timeouts with an injected submit stub; no I/O' },
    { file: 'tests/cost.test.ts', reason: 'instance hourly-rate table and cost/uptime warning text; pure function' },
    { file: 'tests/skill-matrix.test.ts', reason: 'member tags plus VCS to required skill names; pure function' },
    { file: 'tests/code-intelligence-tests.test.ts', reason: 'test-path classification of path strings; pure function' },
    { file: 'tests/code-intelligence-freshness.test.ts', reason: 'index-behind-HEAD note from two sha strings; pure function' },
    { file: 'tests/gpu-parser.test.ts', reason: 'parses a utilization percentage string; pure function' },
];

// Deliberately broad: a false match keeps a file on macOS, the safe side.
/** Matched against an entry's test file and every module it loads un-mocked. */
export const MACOS_SKIP_CODE_DISQUALIFIER = /\bnode:(fs|os|net|https?|http2|dgram|tls|child_process|worker_threads|cluster|readline|tty|sqlite)\b|(from|import\(|require\()\s*['"](fs|fs\/promises|os|net|http|https|child_process|worker_threads)['"]|process\.(platform|arch|kill)\b|process\.env\.(HOME|USERPROFILE|SHELL|TMPDIR|APPDATA|LOCALAPPDATA)\b|\bspawn(Sync)?\b|\bexec(File|Sync|FileSync)?\(|sqlite|onnx|ssh2|node-pty|keytar|\.listen\(|\bSIG(TERM|KILL|INT|HUP)\b|\bfetch\(|WebSocket/i;
/** Matched against an entry's test file: security, shell, install, OS, encoding, timezone and file-semantics terms. */
export const MACOS_SKIP_TEST_DISQUALIFIER = /secret|token|credential|password|auth(?!or)|bearer|encrypt|decrypt|redact|permission|\bgrant|travers|isAbsolute|escap|quot(e|ing)|inject|shell|bash|zsh|powershell|install|upgrade|keychain|launchd|systemd|darwin|linux|win32|windows|macos|CRLF|\\r\\n|encoding|\btmp\b|tmpdir|mkdtemp|chmod|symlink|realpath|lock|\bTZ\b|timezone/i;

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

/** The vitest files the core lane skips on macOS only. */
export function macosSkipInCoreFiles() {
    return MACOS_SKIP_IN_CORE_VITEST.map((e) => e.file);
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
        ...(platform === 'darwin' ? macosSkipInCoreFiles() : []),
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
