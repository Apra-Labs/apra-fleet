import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Namespace import on purpose (see vcs-auth-extraction-facade.test.mjs and
// phase0-seams-facade.test.mjs): a STATIC named import of a symbol this suite
// is checking for would turn a dropped re-export into a module-load
// SyntaxError that kills this whole file before assertion (1) can name the
// missing symbol. Every runner.js-sourced symbol below is reached via
// `runner.<name>`.
import * as runner from '../fleet-sprint/runner.js';
// selectStreaks was module-private to the pre-move runner.js region and stays
// module-private to worklists.mjs after the move (runner.js imports it back,
// but does not re-export it) -- it is only reachable directly from
// worklists.mjs, never through the runner.js facade.
import { selectStreaks } from '../fleet-sprint/worklists.mjs';
// apra-fleet-3swo.53: shared with phase3-dispatch-engine-completeness.test.mjs
// -- see that module's header for why this was extracted. (excerptChildOutput
// also lives there, used internally by handleNestedSuiteSpawnResult; this file
// has no direct use for it. The excerpt cap IS used directly, by section (6)
// case (b4), to prove the failing entry it asserts on really does sit outside
// the quoted tail window.)
import {
    handleNestedSuiteSpawnResult,
    extractFailingTapEntries,
    MAX_NESTED_SUITE_FAILURE_EXCERPT_CHARS,
} from './helpers/nested-suite-spawn.mjs';
// apra-fleet-j918.7.1: the six handler unit cases this file shares verbatim
// with phase3-dispatch-engine-completeness.test.mjs now live in one
// table-driven factory, instantiated below with this gate's own tuple.
import { describeHandleNestedSuiteSpawnResultCases } from './helpers/nested-suite-spawn-cases.mjs';

// =============================================================================
// apra-fleet-3swo.3.7 -- prove Phase 1's leaf extractions (sprint-args.mjs
// apra-fleet-3swo.3.3, prompts.mjs apra-fleet-3swo.3.4, worklists.mjs
// apra-fleet-3swo.3.5, abort.mjs/branch-ensure.mjs apra-fleet-3swo.3.6, on
// top of the already-tested vcs-auth.mjs apra-fleet-3swo.3.1/3.2) left
// runner.js's public surface unchanged and did not smuggle behaviour changes
// into what were meant to be move-only extractions.
// =============================================================================

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SE_DIR = path.join(__dirname, '..');
const RUNNER_PATH = path.join(SE_DIR, 'fleet-sprint/runner.js');
const BRANCH_ENSURE_PATH = path.join(SE_DIR, 'fleet-sprint/branch-ensure.mjs');
const WORKLISTS_PATH = path.join(SE_DIR, 'fleet-sprint/worklists.mjs');
const SPRINT_ARGS_PATH = path.join(SE_DIR, 'fleet-sprint/sprint-args.mjs');

// -----------------------------------------------------------------------------
// The (envVarName, extraTimeoutGuidance) tuple this gate's (6)/(6c) handler
// cases feed the shared handleNestedSuiteSpawnResult helper
// (helpers/nested-suite-spawn.mjs). This gate no longer spawns nested suites
// itself: the golden-transcript files run once, directly, from the package's
// own test glob (test/test-lane-census.test.mjs asserts that; test/nested-mock-
// sprint-run-census.test.mjs forbids re-running them nested).
// -----------------------------------------------------------------------------
const PHASE1_ENV_VAR_NAME = 'PHASE1_NESTED_SUITE_TIMEOUT_MS';
const PHASE1_TIMEOUT_EXTRA_GUIDANCE =
    'or investigate a real hang -- this is not the per-dispatch bd+dolt latency work tracked separately.';

// -----------------------------------------------------------------------------
// (1) runner.js's export surface is a superset of what it exported right
// before the Phase 1 leaf extractions began (git commit e5f7246b, the parent
// of the first leaf-extraction commit c516f0d2 "extract sprint-args.mjs
// move-only"). This literal list is a snapshot of `Object.keys()` on that
// commit's runner.js, taken independently of the module under test (not
// derived from it), so a symbol dropped from BOTH the snapshot and the
// current module would still be caught by a human diffing this list against
// the historical commit -- and, more importantly, a symbol dropped only from
// the CURRENT module fails the superset assertion below loudly.
// -----------------------------------------------------------------------------
const PRE_PHASE1_LEAF_EXPORT_SET = [
    'DEFAULT_CONTEXT_CEILING', 'DEFAULT_EFFORT_THRESHOLD', 'KB_CAPTURE_TYPES', 'KB_MAX_KNOWLEDGE_ENTRIES', 'KB_MAX_PROMOTION_CANDIDATES', 'KB_MIN_PROMOTE_REASON',
    'KB_PROMOTER_ROLES', 'KB_SELF_INJECTING_ROLES', 'MODEL_WEIGHT', 'SIZE_POINTS', 'appendRejectedFindingToParentNotes', 'assignDoerWorklists',
    'beadBlocksDependencyIds', 'buildCostAnalysis', 'buildCredentialReadCommand', 'buildDoerPrompt', 'buildFinalVerdictPrompt', 'buildHarvesterPrompt',
    'buildPlannerPrompt', 'buildRejectedNewTaskResurfaceLines', 'buildReviewerPrompt', 'captureDoltConflictDump', 'checkMemberTopology', 'claimBeadsBatched',
    'classifyDoltFailure', 'classifyGitFailure', 'classifyVerifySet', 'clearMemberOsCache', 'clearResubmittedNewTask', 'commandResultToSoftGit',
    'computeBranchSlug', 'computeChildFloor', 'computeLaneEffort', 'createChildBeadWithAllocatedId', 'createDeployPermissionsProvisioner', 'createHttpChildIdAllocatorClient',
    'createHttpDoltPushMutexClient', 'createKbPrimingClient', 'createKbWorkClient', 'createLlmAuthSelfHealCallback', 'createMcpChildIdAllocatorClient', 'createMcpDoltPushMutexClient',
    'createMemberReservationClient', 'createMemberSessionGuard', 'createMemberVcsProviderResolver', 'createRoundSessionRegistry', 'createUnattendedAutoProvisioner', 'createVcsAuthPreflightCallback',
    'createVcsAuthSelfHealCallback', 'decideEnsureBranchAction', 'doltPullBefore', 'doltPushAfter', 'extractConflictingTables', 'extractContestedBeadIds',
    'extractDoltRemoteUrl', 'finalizeAbort', 'findDoltDivergedCause', 'goalPriorityMax', 'groupStreaksFromLaneMetadata', 'hasContextHeadroomForResume',
    'installFatalDiagnosticsGuard', 'isMemberSyncRemoteConfigured', 'isNoMutationDispatchFailure', 'isReviewerContractViolation', 'isTerminalSprintFailure', 'isTypedAbortError',
    'kbKnowledgeBlock', 'kbPromotionBlock', 'kbQueryTerms', 'main', 'meta', 'normalizeTierToken',
    'parseBdJson', 'parseOwnerRepoFromRemoteUrl', 'parseRepoScopeFromRemoteUrl', 'parseUnmergedPaths', 'partitionByGoalMembership', 'persistNewTaskBestEffort',
    'preflightBeadsHealthGate', 'reconcilePendingRejectedNewTasks', 'resolveMemberOs', 'resolveMemberTarget', 'resolveTerminalReason', 'resolveWorklistTierPolicy',
    'resultText', 'resyncReacquiredMember', 'sanitizeNewTaskDescription', 'sanitizeNewTaskTitle', 'sanitizePrText', 'streakEffortPoints',
    'streakMinPriority', 'streakRequiredTier', 'syncMemberAfter', 'syncMemberAfterOrdered', 'syncMemberBefore', 'toolErrorText',
    'trackRejectedNewTaskForResurfacing', 'validateArgs', 'validateBranchName', 'validateIssueId', 'validateNewTask', 'vcsCredentialLabelForProvider',
    'verifyDoerStreakClosed', 'vetKbWork', 'withDispatchWatchdog',
];

describe('(1) runner.js re-exports every symbol it exported before the Phase 1 leaf extractions', () => {
    test('the explicit 105-symbol baseline is exactly covered (no accidental duplicates/typos)', () => {
        assert.equal(PRE_PHASE1_LEAF_EXPORT_SET.length, 105);
        assert.equal(new Set(PRE_PHASE1_LEAF_EXPORT_SET).size, 105, 'no duplicates in the baseline list');
    });

    test('the current runner.js export set is a superset of the pre-Phase-1-leaf baseline', () => {
        const current = new Set(Object.keys(runner));
        const missing = PRE_PHASE1_LEAF_EXPORT_SET.filter((name) => !current.has(name));
        assert.deepEqual(
            missing,
            [],
            `runner.js dropped previously-exported symbol(s): ${missing.join(', ')}. A Phase 1 leaf extraction (sprint-args.mjs/prompts.mjs/worklists.mjs/abort.mjs/branch-ensure.mjs) must re-export every symbol it moved.`,
        );
        for (const name of PRE_PHASE1_LEAF_EXPORT_SET) {
            assert.notEqual(runner[name], undefined, `runner.${name} must be defined, not just an own-enumerable key`);
        }
    });

    test('falsification: removing the decideEnsureBranchAction re-export line demonstrably breaks the superset assertion, then the line is restored', async () => {
        // Sandboxed copy, not the live tracked runner.js -- this file is
        // statically imported (via '../fleet-sprint/runner.js') by every other
        // test in a full `npm test` run (test-concurrency=8, dozens of files as
        // separate processes at once); mutating the shared tracked file in
        // place, even briefly and even restored synchronously, risks a
        // concurrent process observing it mid-edit. See phase0-seams-facade
        // .test.mjs for the identical rationale and cleanup convention.
        const realRunnerContentBefore = fs.readFileSync(RUNNER_PATH, 'utf-8');
        const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase1-leaf-facade-'));
        assert.ok(
            fs.realpathSync(sandboxDir).startsWith(fs.realpathSync(os.tmpdir())),
            'the sandbox must live under os.tmpdir(), not the repo tree',
        );
        try {
            const sandboxFleetSprint = path.join(sandboxDir, 'fleet-sprint');
            fs.cpSync(path.join(SE_DIR, 'fleet-sprint'), sandboxFleetSprint, { recursive: true });
            // Restore workspace package resolution for the copy: runner.js
            // imports @apralabs/* workspace packages via bare specifiers Node
            // resolves by walking up node_modules from the importing file, and
            // a sandbox copy under os.tmpdir() has no such chain to the repo
            // root without this symlink. rmSync at cleanup only unlinks the
            // symlink, never recurses into the real directory it targets.
            let dir = SE_DIR;
            let hoisted;
            for (;;) {
                const candidate = path.join(dir, 'node_modules', '@apralabs');
                if (fs.existsSync(candidate)) { hoisted = path.join(dir, 'node_modules'); break; }
                const parent = path.dirname(dir);
                if (parent === dir) throw new Error(`could not locate a node_modules/@apralabs directory above ${SE_DIR}`);
                dir = parent;
            }
            // junction on win32: needs no symlink privilege (plain 'dir' symlinks EPERM
            // without Developer Mode/admin); rmSync unlinks it without recursing.
            fs.symlinkSync(hoisted, path.join(sandboxDir, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');

            const sandboxRunnerPath = path.join(sandboxFleetSprint, 'runner.js');
            const originalContent = fs.readFileSync(sandboxRunnerPath, 'utf-8');

            const reExportLine = 'export { decideEnsureBranchAction };';
            assert.ok(
                originalContent.includes(reExportLine),
                'expected runner.js to contain the exact decideEnsureBranchAction re-export line this test removes',
            );

            const before = await import(`${pathToFileURL(sandboxRunnerPath).href}?facade-sanity=${Date.now()}-${Math.random()}`);
            assert.equal(typeof before.decideEnsureBranchAction, 'function', 'sandbox copy must be faithful before any mutation');

            const brokenContent = originalContent.replace(`${reExportLine}\n`, '');
            assert.notEqual(brokenContent, originalContent, 'the re-export line must actually have been removed');
            fs.writeFileSync(sandboxRunnerPath, brokenContent, 'utf-8');
            const broken = await import(`${pathToFileURL(sandboxRunnerPath).href}?facade-broken=${Date.now()}-${Math.random()}`);
            assert.equal(
                broken.decideEnsureBranchAction,
                undefined,
                'removing the re-export line must make decideEnsureBranchAction unresolvable through the facade -- proving assertion (1) above is not vacuous',
            );
            // Same fact the superset assertion checks, replayed against the
            // broken sandbox copy: the baseline name must fail the presence
            // check exactly as it would in the real assertion above.
            assert.ok(
                PRE_PHASE1_LEAF_EXPORT_SET.includes('decideEnsureBranchAction'),
                'decideEnsureBranchAction must be part of the baseline this falsification is demonstrating',
            );
            assert.equal(Object.prototype.hasOwnProperty.call(broken, 'decideEnsureBranchAction'), false);

            fs.writeFileSync(sandboxRunnerPath, originalContent, 'utf-8');
            const restored = await import(`${pathToFileURL(sandboxRunnerPath).href}?facade-restored=${Date.now()}-${Math.random()}`);
            assert.equal(typeof restored.decideEnsureBranchAction, 'function', 'the re-export line must be restored before this task completes');
            assert.equal(fs.readFileSync(sandboxRunnerPath, 'utf-8'), originalContent, 'sandbox runner.js must be byte-identical to its original content once restored');
        } finally {
            fs.rmSync(sandboxDir, { recursive: true, force: true });
        }

        const realRunnerContentAfter = fs.readFileSync(RUNNER_PATH, 'utf-8');
        assert.equal(realRunnerContentAfter, realRunnerContentBefore, 'the real, tracked fleet-sprint/runner.js must be byte-identical before and after this test');
    });
});

// -----------------------------------------------------------------------------
// (2) Every direct importer of fleet-sprint/runner.js resolves.
//
// The bead description calls for literally importing each importer module and
// asserting no resolution error. That is safe for most importers (test files,
// bin/cli.mjs, src/supervisor/*), but at least one -- scripts/dolt-settle-
// integration.mjs -- calls its own `main()` UNCONDITIONALLY at module-
// evaluation time (no isMainModule() guard) and that main() opens a real MCP
// connection and performs live dolt operations. Dynamically importing it here
// would fire that live side effect from a unit test, which this suite must
// never do. A named-import resolution failure is, by ECMAScript module
// semantics, a purely SYNTACTIC/link-time fact: `import { x } from mod`
// fails at link time (before mod or the importer evaluate) iff mod does not
// export `x`. So this check is done statically -- for every file that
// imports named bindings from fleet-sprint/runner.js, every one of those
// binding names must exist on the runner.js export surface -- which proves
// the identical fact ("no resolution error") without executing any
// importer's top-level code.
//
// THIS SECTION IS NOW THE SINGLE HOME OF THAT CHECK. The Phase-4 gate carried a
// byte-for-byte equivalent copy (section (2) of
// phase4-move-only-completeness.test.mjs): same two import regexes, same
// named-clause parser, same "every imported binding exists on runner.js's export
// surface" assertion, differing only in how it discovered importers (a git-grep
// of tracked files under this package, versus the disk walk below). The two
// discovery routes were measured against each other before the duplicate was
// deleted and returned the SAME 84 importers, with the walk strictly broader in
// principle (it also sees untracked and .ts files). The copy went with the rest
// of the Phase-4 move-only probe; the coverage did not move, because it was
// already here.
//
// The deleted dynamic probe had excluded bin/ and scripts/ entrypoints from
// execution (they self-invoke main() when loaded under `node --test`) and named
// THIS static check as the thing that covered them instead. Nothing else does,
// so the entrypoint-coverage test below pins that they stay in the checked set:
// a future narrowing of findImporters() that quietly dropped those directories
// would otherwise take the entrypoints' only facade proof with it, silently.
// -----------------------------------------------------------------------------
describe('(2) every direct importer of fleet-sprint/runner.js resolves the bindings it imports', () => {
    const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage', '.gitnexus', 'build']);
    const EXTS = new Set(['.mjs', '.js', '.ts']);

    function walk(dir, out) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.name.startsWith('.') && entry.name !== '.claude') continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (SKIP_DIRS.has(entry.name)) continue;
                walk(full, out);
            } else if (EXTS.has(path.extname(entry.name))) {
                out.push(full);
            }
        }
        return out;
    }

    function parseNamedClause(clause) {
        const inner = clause.trim().replace(/^\{/, '').replace(/\}$/, '');
        return inner
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
            .map((part) => {
                const asMatch = part.match(/^([A-Za-z_$][\w$]*)\s+as\s+[A-Za-z_$][\w$]*$/);
                return asMatch ? asMatch[1] : part;
            });
    }

    // `import { a, b as c } from '...'` and `import * as ns from '...'`.
    const STATIC_IMPORT_RE = /import\s*(\*\s*as\s+[A-Za-z_$][\w$]*|\{[^}]*\})\s*from\s*(['"])([^'"]*)\2/g;
    // `const { a, b as c } = await import('...')` (the one dynamic-import
    // importer in this repo, test/supervisor-sprint-identity.test.mjs).
    const DYNAMIC_IMPORT_RE = /(?:const|let)\s*\{([^}]*)\}\s*=\s*await\s+import\(\s*(['"])([^'"]*)\2\s*\)/g;
    const RUNNER_SPEC_RE = /fleet-sprint\/runner\.js$/;

    function findImporters() {
        const files = walk(SE_DIR, []);
        const importers = new Map();
        for (const file of files) {
            if (path.resolve(file) === path.resolve(RUNNER_PATH)) continue;
            const src = fs.readFileSync(file, 'utf8');
            let m;
            STATIC_IMPORT_RE.lastIndex = 0;
            while ((m = STATIC_IMPORT_RE.exec(src))) {
                if (!RUNNER_SPEC_RE.test(m[3])) continue;
                const clause = m[1].trim();
                const names = clause.startsWith('*') ? [] : parseNamedClause(clause);
                if (!importers.has(file)) importers.set(file, []);
                importers.get(file).push(...names);
            }
            DYNAMIC_IMPORT_RE.lastIndex = 0;
            while ((m = DYNAMIC_IMPORT_RE.exec(src))) {
                if (!RUNNER_SPEC_RE.test(m[3])) continue;
                const names = parseNamedClause(m[1]);
                if (!importers.has(file)) importers.set(file, []);
                importers.get(file).push(...names);
            }
        }
        return importers;
    }

    test('at least 65 files directly import fleet-sprint/runner.js (the bead description said "67"; a live repo scan at the time this test was written found 70 -- both are well above this floor, and the floor -- not a brittle exact count -- is what this assertion pins)', () => {
        const importers = findImporters();
        assert.ok(
            importers.size >= 65,
            `expected at least 65 direct importers of fleet-sprint/runner.js, found ${importers.size}`,
        );
    });

    test('every named binding every importer imports from runner.js exists on its export surface', () => {
        const importers = findImporters();
        const exportSet = new Set(Object.keys(runner));
        const problems = [];
        for (const [file, names] of importers) {
            for (const name of names) {
                if (!exportSet.has(name)) {
                    problems.push(`${path.relative(SE_DIR, file)}: imports '${name}' from fleet-sprint/runner.js, which does not export it`);
                }
            }
        }
        assert.deepEqual(problems, [], `unresolved import(s) found:\n${problems.join('\n')}`);
    });

    // The entrypoint classes are the ones with no other facade proof: they are
    // never run by the package's `test/*.test.mjs` glob, and the Phase-4 dynamic
    // probe that used to exist explicitly skipped executing them (they
    // self-invoke main() when loaded under `node --test`) on the stated grounds
    // that this static check covered them. Assert they are actually in the set,
    // and that they actually contribute named bindings to it -- a set that
    // contained them but took zero bindings from them would satisfy the
    // resolution test above vacuously.
    test('the checked set includes the bin/ and scripts/ entrypoint importers, which nothing else covers', () => {
        const byRel = new Map(
            [...findImporters()].map(([file, names]) => [path.relative(SE_DIR, file).split(path.sep).join('/'), names]),
        );
        const inDir = (prefix) => [...byRel.keys()].filter((f) => f.startsWith(`${prefix}/`));
        for (const prefix of ['bin', 'scripts']) {
            const found = inDir(prefix);
            assert.ok(
                found.length > 0,
                `no ${prefix}/ importer of fleet-sprint/runner.js is in the checked set; `
                + `either discovery stopped walking ${prefix}/ or the entrypoints stopped importing the facade. `
                + `Checked set: ${[...byRel.keys()].slice(0, 10).join(', ')}...`,
            );
            const named = found.filter((f) => byRel.get(f).length > 0);
            assert.ok(
                named.length > 0,
                `${prefix}/ importers are discovered (${found.join(', ')}) but contribute no named bindings, `
                + 'so the resolution assertion above says nothing about them',
            );
        }
    });
});

// -----------------------------------------------------------------------------
// (5) The newly extracted pure helpers run with no injected agent, command or
// callTool -- each is called directly with plain data only. If any of them
// actually reached for one of those hooks, calling it without one would throw
// a TypeError (x is not a function) rather than return a well-formed result.
// -----------------------------------------------------------------------------
// Strips '//...' and '/*...*/' comments before a source-text call-shape check
// below, so a doc comment merely MENTIONING agent()/command()/callTool() (as
// several of these modules' own header comments do, to document why they are
// pure) does not register as a false-positive real call site.
function stripComments(src) {
    return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

describe('(5) the extracted pure helpers run with no injected agent, command or callTool', () => {
    const BRANCH_ENSURE_SRC = stripComments(fs.readFileSync(BRANCH_ENSURE_PATH, 'utf8'));
    const WORKLISTS_SRC = stripComments(fs.readFileSync(WORKLISTS_PATH, 'utf8'));
    const SPRINT_ARGS_SRC = stripComments(fs.readFileSync(SPRINT_ARGS_PATH, 'utf8'));

    test('decideEnsureBranchAction (branch-selection decision) runs from plain probe results, with no agent/command/callTool call anywhere in branch-ensure.mjs', () => {
        assert.doesNotMatch(BRANCH_ENSURE_SRC, /\b(agent|command|callTool)\s*\(/, 'branch-ensure.mjs must not call agent()/command()/callTool() anywhere -- it is documented pure');

        const result = runner.decideEnsureBranchAction({
            branch: 'fleet-sprint/phase1-leaf-facade-check',
            baseBranch: 'main',
            branchFetchOk: true,
            branchFetchError: null,
            localBranchExists: false,
            localTipStatus: null,
        });
        assert.equal(result.action, 'checkout');
        assert.equal(result.reused, false);
        assert.equal(result.command, 'git checkout -B fleet-sprint/phase1-leaf-facade-check origin/fleet-sprint/phase1-leaf-facade-check');

        const abortResult = runner.decideEnsureBranchAction({
            branch: 'fleet-sprint/phase1-leaf-facade-check',
            baseBranch: 'main',
            branchFetchOk: false,
            branchFetchError: 'fatal: unable to access remote (network down)',
            localBranchExists: false,
            localTipStatus: null,
        });
        assert.equal(abortResult.action, 'abort');
    });

    test('selectStreaks (streak-assignment validation) runs from a plain candidate + ready-bead array, with no agent/command call anywhere in worklists.mjs', () => {
        assert.doesNotMatch(WORKLISTS_SRC, /\b(agent|command|callTool)\s*\(/, 'worklists.mjs must not call agent()/command()/callTool() anywhere -- it is documented pure');

        const currentReady = [{ id: 'phase1-leaf-a' }, { id: 'phase1-leaf-b' }];
        const ok = selectStreaks({ streaks: [['phase1-leaf-a'], ['phase1-leaf-b']] }, currentReady);
        assert.equal(ok.usedFallback, false);
        assert.deepEqual(ok.streaks, [[{ id: 'phase1-leaf-a' }], [{ id: 'phase1-leaf-b' }]]);

        // Malformed candidate: falls back to one-bead-per-streak, still no
        // agent/command needed.
        const fallback = selectStreaks(null, currentReady);
        assert.equal(fallback.usedFallback, true);
        assert.deepEqual(fallback.streaks, [[{ id: 'phase1-leaf-a' }], [{ id: 'phase1-leaf-b' }]]);
    });

    test('validateArgs runs from a plain args object with no callTool key set, with no agent/command call anywhere in sprint-args.mjs', () => {
        assert.doesNotMatch(SPRINT_ARGS_SRC, /\b(agent|command)\s*\(/, 'sprint-args.mjs must not call agent()/command() anywhere -- validation runs before any dispatch');

        const validated = runner.validateArgs({
            target_issues: ['apra-fleet-phase1-leaf-check.1'],
            members: ['solo'],
            branch: 'fleet-sprint/phase1-leaf-facade-check',
            base_branch: 'main',
        });
        assert.equal(validated.branch, 'fleet-sprint/phase1-leaf-facade-check');
        assert.equal(validated.baseBranch, 'main');
        assert.deepEqual(validated.targetIssues, ['apra-fleet-phase1-leaf-check.1']);
        // callTool was never present in the input object at all -- proving
        // validateArgs does not require one to run.
        assert.equal(Object.prototype.hasOwnProperty.call({
            target_issues: ['apra-fleet-phase1-leaf-check.1'],
            members: ['solo'],
            branch: 'fleet-sprint/phase1-leaf-facade-check',
            base_branch: 'main',
        }, 'callTool'), false);
    });
});

// =============================================================================
// (6) apra-fleet-3yuu.2 -- prove the extracted timeout-error handler works
// correctly over synthesized spawnSync results, without spawning real nested
// suites.
//
// apra-fleet-j918.7.1: the six cases below ((a) ETIMEDOUT, (b) non-zero status
// wraps, (b2) excerpt cap, (b3) classification is by error.code, (c) success,
// and the single-definition identity case) used to be duplicated near-verbatim
// here and in phase3-dispatch-engine-completeness.test.mjs section (6b),
// differing only in the (envVarName, budgetSource, extraTimeoutGuidance) tuple.
// They are now defined ONCE in helpers/nested-suite-spawn-cases.mjs and
// instantiated once per gate, with each gate passing its own tuple and its own
// imported handler binding. This gate's tuple is instantiated below; phase3's
// is instantiated from its own file.
// =============================================================================
describeHandleNestedSuiteSpawnResultCases({
    sectionLabel: '(6)',
    handler: handleNestedSuiteSpawnResult,
    envVarName: PHASE1_ENV_VAR_NAME,
    // A representative budget-source string, in the shape this gate used when
    // it still spawned nested suites.
    budgetSource: `the mock-bd default (backend=replay, no ${PHASE1_ENV_VAR_NAME} override set)`,
    extraTimeoutGuidance: PHASE1_TIMEOUT_EXTRA_GUIDANCE,
});

// =============================================================================
// (6c) phase1-only -- cases added AFTER the shared table was extracted, so they
// are not part of describeHandleNestedSuiteSpawnResultCases(). Kept verbatim
// here (and mirrored in phase3's own file) because the comment below explains
// why this one is deliberately pinned in BOTH callers of the shared handler.
// =============================================================================
describe('(6c) the shared handleNestedSuiteSpawnResult names failing inner tests outside the quoted tail', () => {
    // -------------------------------------------------------------------------
    // case (b4): the reporting hole is a property of the SHARED handler, not
    // of which child produced the stream: a nested mock-sprint step hit it on
    // Windows CI with a ~1.6MB child whose single `not ok` sat far outside the
    // 4000-char tail the wrapped message quoted, leaving a failure report that
    // named no failing test. This case is a pure unit test of
    // handleNestedSuiteSpawnResult that spawns nothing. Pinned in BOTH gates deliberately --
    // the handler is shared (helpers/nested-suite-spawn.mjs), and the
    // extraction regressing in one gate's favour while the other stays green
    // is exactly the desynchronization that extraction existed to prevent.
    // -------------------------------------------------------------------------
    test('case (b4): a failing entry OUTSIDE the quoted tail window is still named -- the positional tail alone never identified it', () => {
        const failingName = 'mock sprint: a scenario whose name only the TAP entry carries';
        const failingError = 'Expected the sprint to abort on its own, got a hung run';
        const lines = ['TAP version 13'];
        // Sized so the synthesized stream clears the megabyte-scale
        // precondition asserted below (the real failing child emitted
        // 1,621,552 chars).
        const TOTAL = 800;
        for (let n = 1; n <= TOTAL; n += 1) {
            if (n === 3) {
                lines.push(`not ok ${n} - ${failingName}`);
                lines.push('  ---');
                lines.push("  type: 'test'");
                lines.push("  failureType: 'testCodeFailure'");
                lines.push('  error: |-');
                lines.push(`    ${failingError}`);
                lines.push("  code: 'ERR_TEST_FAILURE'");
                lines.push('  ...');
            } else {
                lines.push(`ok ${n} - mock sprint: filler scenario ${n}`);
                lines.push('  ---');
                lines.push("  type: 'test'");
                lines.push('  ...');
            }
            for (let k = 0; k < 20; k += 1) {
                lines.push(`# [Workflow Log] filler diagnostic line ${n}/${k} -- padding to reproduce the real stream width`);
            }
        }
        lines.push(`1..${TOTAL}`, `# tests ${TOTAL}`, `# pass ${TOTAL - 1}`, '# fail 1');
        const stdout = lines.join('\n');

        // Falsification precondition: the name is genuinely absent from the
        // tail window, so a tail-only implementation cannot pass this.
        assert.ok(stdout.length > 1_000_000, `the synthesized stream must be megabyte-scale like the real one; got ${stdout.length}`);
        assert.ok(
            !stdout.slice(-MAX_NESTED_SUITE_FAILURE_EXCERPT_CHARS).includes(failingName),
            'the failing test name must be absent from the quoted tail window, or this case proves nothing',
        );

        const err = new Error('Command failed: node --test failed with exit code 1');
        err.status = 1;
        err.stdout = stdout;
        err.stderr = '';

        let caught;
        try {
            handleNestedSuiteSpawnResult('mock-sprint', err, 900_000, 'the default (no PHASE1_NESTED_SUITE_TIMEOUT_MS override set)', PHASE1_ENV_VAR_NAME);
            assert.fail('should have thrown an error');
        } catch (e) {
            caught = e;
        }

        assert.ok(caught.message.includes(failingName), `the wrapped message must NAME the failing inner test; got:\n${caught.message}`);
        assert.ok(caught.message.includes(failingError), `the wrapped message must carry the failing test's own error text; got:\n${caught.message}`);
        assert.ok(
            caught.message.length < 20_000,
            `wrapped message must stay length-capped once failing entries are appended; got length ${caught.message.length}`,
        );
        const wrapperPrefix = caught.message.split('child stdout (tail):')[0];
        assert.ok(wrapperPrefix.includes('did NOT expire'), `wrapper prefix must still classify this as an inner child failure; got: ${wrapperPrefix}`);
        assert.ok(
            !wrapperPrefix.includes('timed out') && !wrapperPrefix.includes('exceeded its'),
            `appending failing entries must never leak into the wrapper prefix's timeout classification; got: ${wrapperPrefix}`,
        );
        assert.equal(caught.cause, err, 'original spawn error must still be reachable as .cause');

        // The extraction itself: every failure counted, indented (subtest)
        // entries recognised too, and an unterminated YAML block bounded
        // rather than running away to the end of a megabyte-scale string.
        const nested = extractFailingTapEntries(
            'ok 1 - fine\n    not ok 2 - an indented subtest failure\n      ---\n      error: |-\n        inner boom\n      ...\nok 3 - fine\n',
        );
        assert.equal(nested.total, 1, 'an indented subtest failure must still be found');
        assert.ok(nested.entries[0].includes('an indented subtest failure'), `expected the subtest entry; got: ${nested.entries[0]}`);
        assert.ok(nested.entries[0].includes('inner boom'), `expected the subtest's error text; got: ${nested.entries[0]}`);
        assert.ok(!nested.entries[0].includes('ok 3 - fine'), `the entry must stop at its own YAML terminator; got: ${nested.entries[0]}`);
        assert.deepEqual(extractFailingTapEntries(undefined), { total: 0, entries: [] }, 'undefined stdout must not throw');
        assert.deepEqual(extractFailingTapEntries(''), { total: 0, entries: [] }, 'empty stdout must not throw');
    });
});

// =============================================================================
// Falsification note for criterion (4): reverting the ETIMEDOUT handling in
// handleNestedSuiteSpawnResult (removing the "if (spawnError.code ===
// 'ETIMEDOUT')" branch) makes case (a) fail: it would fall through to the
// non-timeout wrapping and lose the budget-exceeded wording.
//
// Falsification note for apra-fleet-80q3.1 (cases (b) and (b2)): reverting
// the non-timeout branch to a bare `throw spawnError;` (dropping the wrapping
// added for apra-fleet-80q3.1) makes case (b) fail on every one of its
// "did NOT expire" / "exit status: 1" / cause-preservation assertions, since
// the thrown object would again be the bare original error with none of that
// text, and case (b2) would fail because an unwrapped error's message is the
// original short "Command failed: ..." text, never containing "truncated".
//
// Cases (a)/(b)/(b2) now live in helpers/nested-suite-spawn-cases.mjs and run
// here via the (6) instantiation above, so these mutations are still observed
// from this file -- and, because the same table also runs under phase3's
// tuple, each of them now fails BOTH gates instead of one.
// =============================================================================
