import { test, describe } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FleetWorkflow } from '@apralabs/apra-fleet-workflow';
import { WorkflowEngine } from '@apralabs/apra-fleet-workflow/engine';
import {
    validateArgs,
    validateIssueId,
    validateBranchName,
    validateBranchPair,
} from '../fleet-sprint/runner.js';
import { resolveRoleMapWithWarnings, buildRunnerArgs } from '../bin/cli.mjs';
import { defaultMockCallTool, MOCK_MEMBER_WORK_FOLDER, isVcsPayloadStagingCommand, withStagedBody } from './helpers/mock-sprint-harness.mjs';
import { synthesizeToolVersion } from './helpers/bd-replay.mjs';
import { BEADS_RECOMPUTE_BLOCKED_COMMAND, BEADS_RECOMPUTE_BLOCKED_MARKER } from '../fleet-sprint/beads-identity-check.mjs';

// Unit + mock-level tests for apra-fleet-unw.14: the CLI->runner argument
// contract (validateArgs/validateIssueId/validateBranchName), and proof
// that valid branch/goal/base_branch/max_cycles values (a) actually reach
// the runner's execution and (b) a malicious/invalid arg is rejected
// BEFORE any fleet dispatch (A7 defense in depth).

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RUNNER_SCRIPT_PATH = path.join(__dirname, '../fleet-sprint/runner.js');

const VALID_ARGS = Object.freeze({
    target_issues: ['bd-1', 'bd-2'],
    members: ['local'],
    branch: 'fleet-sprint/feature-x',
    base_branch: 'main',
});

// ---------------------------------------------------------------------------
// validateArgs / validateIssueId / validateBranchName -- pure unit tests
// ---------------------------------------------------------------------------

/**
 * The orchestrator-side bookkeeping `bd` commands of a dispatch log. Excluded
 * as per-member work: `bd dolt *` and `bd config get sync.remote` (the
 * beads-sync bracket around each dispatched agent's own call), `bd where` and
 * `bd --version` (per-member identity/pin probes), and the beads-link reads
 * the sync bracket takes on that same member right before/after its
 * `bd dolt pull` and right before its `bd dolt push` (the link guard reads
 * the clone that pulls or pushes, never the backlog member).
 */
function orchestratorBdDispatches(dispatchLog) {
    const isSyncBracket = (d) => d && (d.command.startsWith('bd dolt') || d.command.startsWith('bd config get sync.remote'));
    const bd = dispatchLog.filter((d) => d.command.startsWith('bd '));
    return bd.filter((d, i) => {
        // The one-time is_blocked repair also runs on every beads-reading member.
        if (isSyncBracket(d) || d.command.startsWith('bd where') || d.command === 'bd --version' || d.command === BEADS_RECOMPUTE_BLOCKED_COMMAND) return false;
        if (d.command === 'bd list --all --limit 0 --json --brief') {
            const sameMember = (j) => (bd[j] && bd[j].member_name === d.member_name ? bd[j] : null);
            if (isSyncBracket(sameMember(i - 1)) || isSyncBracket(sameMember(i + 1))) return false;
        }
        return true;
    });
}

describe('validateIssueId', () => {
    test('accepts ids matching the safe pattern', () => {
        for (const id of ['bd-1', 'BD-42', 'epic.1_2', 'a']) {
            assert.strictEqual(validateIssueId(id), id);
        }
    });

    test('rejects shell-injection-style ids', () => {
        assert.throws(() => validateIssueId('BD-1; rm -rf ~'), /Invalid issue id/);
        assert.throws(() => validateIssueId('BD-1 && echo pwned'), /Invalid issue id/);
        assert.throws(() => validateIssueId('BD-1 | cat /etc/passwd'), /Invalid issue id/);
        assert.throws(() => validateIssueId('$(whoami)'), /Invalid issue id/);
        assert.throws(() => validateIssueId('`whoami`'), /Invalid issue id/);
    });

    test('rejects empty string, non-strings', () => {
        assert.throws(() => validateIssueId(''), /Invalid issue id/);
        assert.throws(() => validateIssueId(undefined), /Invalid issue id/);
        assert.throws(() => validateIssueId(42), /Invalid issue id/);
        assert.throws(() => validateIssueId(null), /Invalid issue id/);
    });
});

describe('validateBranchName', () => {
    test('accepts branch names with slashes/dots/dashes/underscores', () => {
        for (const name of ['main', 'fleet-sprint/feature-x', 'release/1.2.3', 'feat_x']) {
            assert.strictEqual(validateBranchName(name, 'branch'), name);
        }
    });

    test('rejects shell-injection-style branch names', () => {
        assert.throws(() => validateBranchName('main; rm -rf ~', 'branch'), /Invalid branch/);
        assert.throws(() => validateBranchName('main && echo pwned', 'base_branch'), /Invalid base_branch/);
    });

    test('rejects empty string / non-strings', () => {
        assert.throws(() => validateBranchName('', 'branch'), /Invalid branch/);
        assert.throws(() => validateBranchName(undefined, 'branch'), /Invalid branch/);
    });
});

describe('validateArgs', () => {
    test('accepts a minimal valid args object and fills in defaults', () => {
        const result = validateArgs(VALID_ARGS);
        assert.deepStrictEqual(result.targetIssues, ['bd-1', 'bd-2']);
        assert.deepStrictEqual(result.members, ['local']);
        assert.strictEqual(result.branch, 'fleet-sprint/feature-x');
        assert.strictEqual(result.baseBranch, 'main');
        assert.strictEqual(result.goal, 'P1/P2'); // default
        assert.strictEqual(result.maxCycles, 5); // default
    });

    test('accepts legacy single target_issue', () => {
        const result = validateArgs({ ...VALID_ARGS, target_issues: undefined, target_issue: 'bd-1' });
        assert.deepStrictEqual(result.targetIssues, ['bd-1']);
    });

    test('accepts explicit goal/max_cycles/requirementsFile/roleMap', () => {
        const result = validateArgs({
            ...VALID_ARGS,
            goal: 'P1',
            max_cycles: 3,
            requirementsFile: 'requirements.md',
            roleMap: { planner: ['member-a'] },
        });
        assert.strictEqual(result.goal, 'P1');
        assert.strictEqual(result.maxCycles, 3);
        assert.strictEqual(result.requirementsFile, 'requirements.md');
        assert.deepStrictEqual(result.roleMap, { planner: ['member-a'] });
    });

    // -------------------------------------------------------------------
    // Stabilization Issue 32: dispatch_timeout_s -- the per-dispatch time
    // budget (timeout_s == max_total_s at every site; integ ceiling 2x).
    // -------------------------------------------------------------------

    test('dispatch_timeout_s defaults to 9000 and accepts an explicit integer >= 60', () => {
        assert.strictEqual(validateArgs(VALID_ARGS).dispatchTimeoutS, 9000);
        assert.strictEqual(validateArgs({ ...VALID_ARGS, dispatch_timeout_s: 600 }).dispatchTimeoutS, 600);
        assert.strictEqual(validateArgs({ ...VALID_ARGS, dispatch_timeout_s: 60 }).dispatchTimeoutS, 60);
    });

    test('dispatch_timeout_s rejects non-integers, sub-60 values, and numeric strings', () => {
        assert.throws(() => validateArgs({ ...VALID_ARGS, dispatch_timeout_s: 59 }), /Invalid dispatch_timeout_s/);
        assert.throws(() => validateArgs({ ...VALID_ARGS, dispatch_timeout_s: 0 }), /Invalid dispatch_timeout_s/);
        assert.throws(() => validateArgs({ ...VALID_ARGS, dispatch_timeout_s: 1.5 }), /Invalid dispatch_timeout_s/);
        // The CLI layer coerces '--dispatch-timeout-s 600' to a number; a
        // string reaching the runner is a caller bug and must fail loudly.
        assert.throws(() => validateArgs({ ...VALID_ARGS, dispatch_timeout_s: '600' }), /Invalid dispatch_timeout_s/);
    });

    // -------------------------------------------------------------------
    // N15 (apra-fleet-unw2.11): roleMap key normalization + the
    // 'orchestrator' application-level pseudo-role.
    // -------------------------------------------------------------------

    test('normalizes mixed-case/whitespace-variant roleMap keys to canonical lowercase', () => {
        const result = validateArgs({
            ...VALID_ARGS,
            roleMap: {
                '  Doer  ': ['member-a'],
                'REVIEWER': ['member-b'],
                'Plan-Reviewer': ['member-c'],
            },
        });
        assert.deepStrictEqual(result.roleMap, {
            doer: ['member-a'],
            reviewer: ['member-b'],
            'plan-reviewer': ['member-c'],
        });
    });

    test('accepts the "backlog" pseudo-role as a roleMap key (not a member of ROLES) without throwing', () => {
        const result = validateArgs({
            ...VALID_ARGS,
            roleMap: { backlog: ['member-a'], doer: ['member-b'] },
        });
        assert.deepStrictEqual(result.roleMap, { backlog: ['member-a'], doer: ['member-b'] });
    });

    test('validateArgs: backlog key -> no warnings; orchestrator alias -> backlog key + one v0.5 warning; conflict -> [Arg Contract] naming both keys', () => {
        const ok = validateArgs({ ...VALID_ARGS, roleMap: { backlog: ['m1'] } });
        assert.deepStrictEqual(ok.roleMap, { backlog: ['m1'] });
        assert.deepStrictEqual(ok.roleMapWarnings, []);
        const aliased = validateArgs({ ...VALID_ARGS, roleMap: { orchestrator: ['m1'] } });
        assert.deepStrictEqual(aliased.roleMap, { backlog: ['m1'] });
        assert.ok(!('orchestrator' in aliased.roleMap));
        assert.equal(aliased.roleMapWarnings.length, 1);
        assert.match(aliased.roleMapWarnings[0], /v0.5/);
        const equal = validateArgs({ ...VALID_ARGS, roleMap: { backlog: ['a'], orchestrator: ['a'] } });
        assert.equal(equal.roleMapWarnings.length, 1);
        assert.throws(
            () => validateArgs({ ...VALID_ARGS, roleMap: { backlog: ['a'], orchestrator: ['b'] } }),
            (e) => /\[Arg Contract\]/.test(e.message) && /"backlog"/.test(e.message) && /"orchestrator"/.test(e.message),
        );
    });

    test('normalizes a mixed-case "Orchestrator" roleMap key to the canonical "backlog" key (deprecated alias)', () => {
        const result = validateArgs({
            ...VALID_ARGS,
            roleMap: { Orchestrator: ['member-a'] },
        });
        assert.deepStrictEqual(result.roleMap, { backlog: ['member-a'] });
    });

    test('rejects roleMap keys that collide once normalized', () => {
        assert.throws(
            () => validateArgs({ ...VALID_ARGS, roleMap: { Doer: ['member-a'], doer: ['member-b'] } }),
            /roleMap: key "doer" normalizes to "doer", which collides/
        );
    });

    test('roleMap is undefined when not passed (no normalization side effect)', () => {
        const result = validateArgs(VALID_ARGS);
        assert.strictEqual(result.roleMap, undefined);
    });

    test('rejects unknown args loudly', () => {
        assert.throws(
            () => validateArgs({ ...VALID_ARGS, bogus_flag: 'x' }),
            /Unknown arg\(s\): bogus_flag/
        );
    });

    test('rejects when both target_issues and target_issue are missing', () => {
        const { target_issues, ...rest } = VALID_ARGS;
        assert.throws(() => validateArgs(rest), /Missing required arg: target_issues/);
    });

    test('rejects when members is missing or empty', () => {
        assert.throws(() => validateArgs({ ...VALID_ARGS, members: undefined }), /Missing required arg: members/);
        assert.throws(() => validateArgs({ ...VALID_ARGS, members: [] }), /Missing required arg: members/);
    });

    test('rejects when branch is missing', () => {
        assert.throws(() => validateArgs({ ...VALID_ARGS, branch: undefined }), /Missing required arg: branch/);
    });

    test('rejects when base_branch is missing', () => {
        assert.throws(() => validateArgs({ ...VALID_ARGS, base_branch: undefined }), /Missing required arg: base_branch/);
    });

    test('rejects branch == base_branch, including refs/heads/ and origin/ spellings of the same branch', () => {
        for (const [branch, base] of [['main', 'main'], ['main', 'origin/main'], ['refs/heads/main', 'main'], ['origin/feat/x', 'refs/heads/feat/x']]) {
            assert.throws(
                () => validateArgs({ ...VALID_ARGS, branch, base_branch: base }),
                (err) => {
                    assert.match(err.message, /^\[Arg Contract\] Invalid branch/);
                    assert.ok(err.message.includes(`"${branch}"`) && err.message.includes(`"${base}"`), err.message);
                    assert.match(err.message, /must differ from base_branch/);
                    return true;
                },
                `expected ${branch} vs ${base} to be rejected`,
            );
        }
    });

    test('validateBranchPair compares case-insensitively (an equal-ignoring-case pair is never legitimate)', () => {
        assert.throws(() => validateBranchPair('Main', 'main'), /must differ from base_branch/);
        assert.throws(() => validateBranchPair('ORIGIN/Feat/X', 'refs/heads/feat/x'), /must differ from base_branch/);
    });

    test('validateBranchPair accepts distinct branches (a prefix match is not equality)', () => {
        assert.doesNotThrow(() => validateBranchPair('fleet-sprint/main', 'main'));
        assert.doesNotThrow(() => validateBranchPair('main-2', 'main'));
        assert.doesNotThrow(() => validateBranchPair('feat/x', 'origin/main'));
    });

    test('rejects a malicious issue id inside target_issues', () => {
        assert.throws(
            () => validateArgs({ ...VALID_ARGS, target_issues: ['BD-1; rm -rf ~'] }),
            /Invalid issue id/
        );
    });

    test('rejects a malicious branch name', () => {
        assert.throws(
            () => validateArgs({ ...VALID_ARGS, branch: 'sprint; rm -rf ~' }),
            /Invalid branch/
        );
    });

    test('rejects an invalid goal value', () => {
        assert.throws(() => validateArgs({ ...VALID_ARGS, goal: 'P9' }), /Invalid goal/);
    });

    test('rejects a non-integer / non-positive max_cycles', () => {
        assert.throws(() => validateArgs({ ...VALID_ARGS, max_cycles: 0 }), /Invalid max_cycles/);
        assert.throws(() => validateArgs({ ...VALID_ARGS, max_cycles: 1.5 }), /Invalid max_cycles/);
        assert.throws(() => validateArgs({ ...VALID_ARGS, max_cycles: 'five' }), /Invalid max_cycles/);
    });

    test('rejects a non-object args value', () => {
        assert.throws(() => validateArgs(null), /args must be an object/);
        assert.throws(() => validateArgs('nope'), /args must be an object/);
        assert.throws(() => validateArgs(['a']), /args must be an object/);
    });

    // -------------------------------------------------------------------
    // expect_beads: the beads identity every member must resolve to
    // (--expect-beads JSON / FLEET_SPRINT_EXPECT_BEADS), consumed by the
    // beads identity precondition.
    // -------------------------------------------------------------------

    test('expect_beads omitted -> expectBeads undefined (expectation comes from the orchestrator)', () => {
        const result = validateArgs(VALID_ARGS);
        assert.strictEqual(result.expectBeads, undefined);
    });

    test('expect_beads as a JSON string is parsed into a normalized identity record', () => {
        const json = JSON.stringify({ beadsDir: '/w/.beads', prefix: 'proj', syncRemote: 'https://example.com/o/r.git', repoRemote: 'https://example.com/o/r.git' });
        const result = validateArgs({ ...VALID_ARGS, expect_beads: json });
        assert.deepStrictEqual(result.expectBeads, {
            beadsDir: '/w/.beads',
            prefix: 'proj',
            syncRemote: 'https://example.com/o/r.git',
            repoRemote: 'https://example.com/o/r.git',
        });
    });

    test('expect_beads as an object (programmatic caller) is accepted and normalized', () => {
        const result = validateArgs({ ...VALID_ARGS, expect_beads: { prefix: ' proj ', extra: 'ignored' } });
        assert.deepStrictEqual(result.expectBeads, { beadsDir: '', prefix: 'proj', syncRemote: '', repoRemote: '' });
    });

    test('expect_beads with invalid JSON is a hard arg error', () => {
        assert.throws(() => validateArgs({ ...VALID_ARGS, expect_beads: '{not json' }), /Invalid expect_beads: not valid JSON/);
    });

    test('expect_beads that names no compared field is rejected', () => {
        assert.throws(() => validateArgs({ ...VALID_ARGS, expect_beads: '{"beadsDir":"/x/.beads"}' }), /at least one of prefix, syncRemote, repoRemote/);
        assert.throws(() => validateArgs({ ...VALID_ARGS, expect_beads: 42 }), /must be a JSON string or an object/);
    });
});

// ---------------------------------------------------------------------------
// Mock-level tests: prove branch/goal/base_branch/max_cycles reach the
// runner's execution (not just parsed and dropped), and that a malicious
// issue id is rejected with zero fleet dispatches.
// ---------------------------------------------------------------------------

/**
 * A minimal spy fleetApi: counts every executeCommand/executePrompt call
 * (so tests can assert "zero fleet dispatches" precisely) and returns a
 * scripted, deterministic response for whichever agentType/command is
 * dispatched so the full runner.js sprint loop can run to completion.
 */
// apra-fleet-7ll: replicate the real execute_command MCP tool's response
// shape (src/tools/execute-command.ts) -- "Exit code: N\n<output>" display
// text PLUS a structuredContent.stdout/stderr/exitCode machine-readable
// channel -- see the identical helper in advanced-mock-runner-test.mjs /
// golden-transcript.test.mjs / budget-live.test.mjs.
function mockCmdResult(code, stdout, stderr = '') {
    const parts = [];
    if (stdout) parts.push(stdout);
    if (stderr) parts.push(`[stderr]\n${stderr}`);
    const output = parts.join('\n') || '(no output)';
    return {
        content: [{ text: `Exit code: ${code}\n${output}` }],
        structuredContent: { exitCode: code, stdout: stdout ?? '', stderr: stderr ?? '' },
    };
}

// apra-fleet-tfx.8.4: raiseVcsPrForMember() mints a just-in-time push+pr
// credential via `args.callTool('provision_vcs_auth', ...)` immediately
// before building/dispatching the VCSModule curl PR-create command --
// without a callTool, the Publish PR step gracefully degrades (see
// apra-fleet-tfx.8.1) and skips PR creation entirely. This standalone
// `(name, args) => Promise<any>` function is passed as the `callTool` KEY
// inside engine.executeFile()'s args object (the exact shape bin/cli.mjs
// wires from its live mcpClient.callTool -- see the 'callTool' known-arg-key
// comment in runner.js), not a property on the fleetApi returned by
// buildSpyFleetApi() -- FleetWorkflow's fleetApi has no callTool slot of its
// own, only executeCommand/executePrompt.
//
// A non-null callTool also activates createMcpDoltPushMutexClient/
// createMcpChildIdAllocatorClient, both of which are read through
// parseCoordinationToolResult() -- it JSON.parse()s the tool's text and
// THROWS on anything that isn't valid JSON (see mock-sprint-harness.mjs's
// defaultMockCallTool doc comment for the identical fix there) -- so
// dolt_push_mutex/child_id_allocator must answer with valid, minimal JSON
// too, not the plain '[OK] mock <name>' prose generic callers elsewhere use.
// apra-fleet-3swo.7.19: `executeCommand` (the spy's OWN executeCommand,
// already in the `({ content, structuredContent }) => Promise` shape
// defaultMockCallTool()'s vcs_credential_exec branch expects -- no adapter
// needed, unlike the finalizeAbort-level test files that pass a `{ ok,
// output, error }`-shaped legacy `command`) lets the fallback below delegate
// to the SAME shared simulator (reusing its placeholder substitution and
// redaction) instead of re-implementing it here.
function spyCallTool(executeCommand) {
    const base = defaultMockCallTool({ executeCommand });
    return function (name, toolArgs) {
        // apra-fleet-647.1.2.1: provisionVcsAuthForMember resolves the member's
        // provider via VCSModule.resolveProvider() (a 'member_detail' call)
        // BEFORE every provision_vcs_auth call.
        if (name === 'member_detail') {
            return Promise.resolve({ content: [{ text: JSON.stringify({ vcsProvider: 'github', folder: MOCK_MEMBER_WORK_FOLDER }) }] });
        }
        if (name === 'provision_vcs_auth') {
            const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
            return Promise.resolve({ content: [{ text: `[OK] Mock ${toolArgs && toolArgs.provider} credentials deployed on "${toolArgs && toolArgs.member_name}"\n  expiresAt: ${expiresAt}\n` }] });
        }
        if (name === 'dolt_push_mutex') {
            const action = toolArgs && toolArgs.action;
            if (action === 'acquire') {
                return Promise.resolve({ content: [{ text: JSON.stringify({ granted: true, token: `mock-dolt-mutex-${Date.now()}` }) }] });
            }
            return Promise.resolve({ content: [{ text: JSON.stringify({ released: true }) }] });
        }
        if (name === 'child_id_allocator') {
            const action = toolArgs && toolArgs.action;
            if (action === 'allocate') {
                return Promise.resolve({ content: [{ text: JSON.stringify({ childId: null, token: null }) }] });
            }
            return Promise.resolve({ content: [{ text: JSON.stringify({ confirmed: true, released: true }) }] });
        }
        return Promise.resolve(base(name, toolArgs));
    };
}

// apra-fleet-eft.6.7: `allBeadsJson`/`readyJson` let a caller substitute the
// canned `bd list --all --limit 0 --json` / `--ready` responses (default:
// the existing single-level bd-1 -> bd-1-child fixture every other test in
// this suite already relies on), so a test can exercise a deeper hierarchy
// (e.g. a 3-level epic->feature->task tree) without duplicating the whole
// spy.
function buildSpyFleetApi(overrides = {}) {
    const {
        allBeadsJson = '[{"id":"bd-1-child","parent":"bd-1","status":"open","title":"Task"}]',
        readyJson = '[{"id":"bd-1-child","parent":"bd-1","status":"open","title":"Task"}]',
    } = overrides;

    const calls = { executeCommand: 0, executePrompt: 0 };
    const commandLog = [];
    const promptLog = [];
    // N15 (apra-fleet-unw2.11): parallel log of { command, member_name } for
    // tests that need to assert WHICH member a given command dispatched to
    // (commandLog above is command-strings-only and used by pre-existing
    // assertions that must not change shape).
    const dispatchLog = [];

    return {
        calls,
        commandLog,
        promptLog,
        dispatchLog,
        executeCommand: async (opts) => {
            calls.executeCommand++;
            commandLog.push(opts.command);
            dispatchLog.push({ command: opts.command, member_name: opts.member_name });

            // stabilization fix 3: bdListScoped now issues a project-wide
            // `bd list --all --limit 0 --json` first and computes scope via
            // an in-memory parent/child BFS from targetIssues -- it never
            // includes a target issue itself, only its descendants (same
            // semantics `bd list --parent <target>` always had). So this
            // canned bead must be a CHILD of 'bd-1' (the target used by
            // every test in this suite), not 'bd-1' itself, or it falls
            // outside scope and every downstream call sees nothing.
            // The beads identity precondition's `bd where --json` probe
            // (fleet-sprint/beads-identity-check.mjs) runs on every member
            // before the first bd read; answer a consistent database so the
            // check passes (sync.remote and origin fall through to the
            // existing default answers below).
            if (/^bd where --json$/.test(opts.command)) {
                return mockCmdResult(0, JSON.stringify({ database_path: '/spy/.beads/dolt', path: '/spy/.beads', prefix: 'bd', schema_version: 1 }));
            }
            // The sprint-start bd/dolt version pin probes: answer with the
            // engine's own pins so the check passes.
            const toolVersion = synthesizeToolVersion(opts.command);
            if (toolVersion) return mockCmdResult(0, toolVersion.stdout);
            const byIdRead = /^bd list --all --limit 0 --json --id "([^"]+)"$/.exec(opts.command);
            if (byIdRead || /^bd list --all --limit 0 --json --brief$/.test(opts.command)) {
                // The target itself must be visible in the snapshot (the engine
                // refuses TARGET_NOT_VISIBLE otherwise); scope still excludes it.
                // The snapshot's by-id text read is answered from the same rows.
                const rows = [...JSON.parse(allBeadsJson), { id: 'bd-1', status: 'open', title: 'Target' }];
                return mockCmdResult(0, JSON.stringify(byIdRead ? rows.filter((b) => byIdRead[1].split(',').includes(b.id)) : rows));
            }
            if (/^bd list .*--ready/.test(opts.command)) {
                // The first TWO ready-list calls return one bead so the
                // sprint can proceed; subsequent calls (post-doer) return
                // none so the develop loop and cycle loop both terminate
                // immediately. Two, not one: apra-fleet-xbu.C6 added an
                // early --ready fetch inside updateDashboard() (to annotate
                // the dashboard's per-bead ready/blocked badge) that now
                // runs once, unconditionally, before pre-sprint validation's
                // own initialBeads --ready check -- so the "give the bead
                // once" allowance has to cover both calls, or pre-sprint
                // validation sees an empty ready list on its very first
                // real check and hard-fails as if there were no work at all.
                const readyCallsSoFar = commandLog.filter((c) => /^bd list .*--ready/.test(c)).length;
                const alreadyReturnedReady = readyCallsSoFar > 2;
                return mockCmdResult(0, alreadyReturnedReady ? '[]' : readyJson);
            }
            // bdListScoped(rest)'s plain, non-empty-but-non---ready/--status
            // filterLabel branch (e.g. updateDashboard()'s
            // `bdListScoped('--json')` for sprintTasks): rest is truthy
            // ('--json'), so bdListScoped skips its cheap in-memory-only
            // path and issues a second project-wide `bd list --json --limit
            // 0` query, then intersects it with the structurally-discovered
            // scope. Mirror the same open-bead set as allBeadsJson so that
            // intersection is non-empty, same as a real `bd` would return.
            if (/^bd list --json --limit 0$/.test(opts.command)) {
                return mockCmdResult(0, allBeadsJson);
            }
            if (/^bd list /.test(opts.command)) {
                return mockCmdResult(0, '[]');
            }
            if (opts.command.includes("existsSync")) {
                return mockCmdResult(0, 'not found');
            }
            // apra-fleet-eft.64.1: the Publish PR step now resolves and
            // classifies `git remote get-url origin` (isHostedGithubRemote())
            // BEFORE deciding whether to attempt `gh pr create` -- answer it
            // with a hosted GitHub URL so this spy's existing generic-fallback
            // empty stdout (below) doesn't misclassify every scenario in this
            // suite as a non-hosted remote and silently divert onto the new
            // skip-PR/direct-close path instead of exercising `gh pr create`.
            if (/^git remote get-url origin\b/.test(opts.command)) {
                return mockCmdResult(0, 'https://github.com/mock-org/mock-repo.git');
            }
            // apra-fleet-tfx.8/tfx.8.4: raiseVcsPrForMember() reads back the
            // just-provisioned push+pr credential's token from the git-
            // credential-helper script, then dispatches VCSModule's `curl
            // ... /pulls` create-pull-request command directly (no `gh`
            // dependency) -- answer both so this spy's PR-raise path is
            // exercised exactly like the real one, instead of silently
            // degrading to "no MCP callTool available" (see `callTool`
            // below) and skipping PR creation altogether.
            if (/^\$HOME\/\.fleet-git-credential-/.test(opts.command)) {
                return mockCmdResult(0, 'protocol=https\nhost=github.com\nusername=x-access-token\npassword=mock-vcs-module-token\n', '');
            }
            if (/^curl -sS -X POST\b/.test(opts.command) && /\/pulls\b/.test(opts.command)) {
                const body = JSON.stringify({ number: 101, html_url: 'https://github.com/mock-org/mock-repo/pull/101' });
                return mockCmdResult(0, `${body}\n201`, '');
            }
            // Review diff base: the engine needs a commit SHA back.
            if (/^git merge-base origin\/\S+ \S+\s*$/.test(opts.command)) {
                return mockCmdResult(0, 'c0ffee0000000000000000000000000000c0ffee', '');
            }
            return mockCmdResult(0, '');
        },
        executePrompt: async (opts) => {
            calls.executePrompt++;
            promptLog.push({ agent: opts.agent, prompt: opts.prompt, timeout_s: opts.timeout_s, max_total_s: opts.max_total_s });

            if (opts.agent === 'plan-reviewer') {
                // apra-fleet-unw.15: plan-reviewer verdicts are now
                // schema-validated JSON (contracts.mjs planReviewerVerdict),
                // not free text.
                return {
                    content: [{
                        text: JSON.stringify({
                            verdict: 'APPROVED',
                            notes: 'Looks good.',
                            taskAssignments: [],
                        })
                    }]
                };
            }
            if (opts.agent === 'reviewer') {
                // apra-fleet-unw.17: the Final Review dispatch (agentType
                // 'reviewer', finalVerdict schema) is distinguished from a
                // regular per-round review (reviewerVerdict schema) by its
                // fixed prompt prefix (buildFinalVerdictPrompt) -- both are
                // schema-validated JSON now, not free text.
                if (opts.prompt.startsWith('Final review for sprint scope issue id(s):')) {
                    return { content: [{ text: JSON.stringify({ verdict: 'PASS', notes: 'Looks good.' }) }] };
                }
                return {
                    content: [{
                        text: JSON.stringify({
                            verdict: 'APPROVED',
                            notes: 'Approved.',
                            reopenIds: [],
                            newTasks: [],
                        })
                    }]
                };
            }
            if (opts.agent === 'deployer') {
                return { content: [{ text: JSON.stringify({ deployed: true, notes: 'Deployed.' }) }] };
            }
            if (opts.agent === 'integ-test-runner') {
                return { content: [{ text: JSON.stringify({ featuresClosed: 0, issuesCreated: 0, passed: true, bugsFiled: [], summary: 'OK.' }) }] };
            }
            if (opts.agent === 'harvester') {
                return { content: [{ text: JSON.stringify({ status: 'OK', notes: 'Harvested.' }) }] };
            }
            return { content: [{ text: 'ok' }] };
        },
    };
}

describe('runner.js mock-level execution', () => {
    test('branch/goal/base_branch/max_cycles reach the runner and are returned/published', async () => {
        const spy = buildSpyFleetApi();
        const workflow = new FleetWorkflow(spy);
        const publishedStates = [];
        workflow.on('state', (evt) => publishedStates.push(evt));
        const engine = new WorkflowEngine(workflow);

        const result = await engine.executeFile(RUNNER_SCRIPT_PATH, {
            target_issue: 'bd-1',
            members: ['local'],
            branch: 'fleet-sprint/reach-test',
            base_branch: 'develop',
            goal: 'P1',
            max_cycles: 1,
            // apra-fleet-tfx.8.4: without a callTool, raiseVcsPrForMember()
            // cannot mint the just-in-time push+pr credential and gracefully
            // degrades to skipping PR creation entirely (apra-fleet-tfx.8.1)
            // -- this test exercises the PR-raise path itself, so it needs a
            // working callTool.
            callTool: spyCallTool(spy.executeCommand),
        }, true);

        assert.strictEqual(result.status, 'success');
        assert.strictEqual(result.branch, 'fleet-sprint/reach-test');
        assert.strictEqual(result.baseBranch, 'develop');
        assert.strictEqual(result.goal, 'P1');
        assert.strictEqual(result.maxCycles, 1);

        const argsState = publishedStates.find((e) => e.namespace === 'sprint-args');
        assert.ok(argsState, 'expected a publishState("sprint-args", ...) call');
        assert.strictEqual(argsState.data.branch, 'fleet-sprint/reach-test');
        assert.strictEqual(argsState.data.baseBranch, 'develop');
        assert.strictEqual(argsState.data.goal, 'P1');
        assert.strictEqual(argsState.data.maxCycles, 1);

        // Git semantics: branch-ensure at start, push+PR at finalization.
        // apra-fleet-zzu: fetch + checkout are two sequential command()
        // calls (not one `a && b` shell string, which PowerShell 5.1
        // rejects) -- assert across the two now-separate entries.
        // stabilization fix 9: a THIRD command was added -- a failSoft fetch of
        // origin/<branch> itself, so real pushed sprint work is adopted
        // instead of always being force-reset to base. This spy's git/gh
        // interceptor succeeds for any command by default, so the fetch
        // "succeeds" here and the checkout adopts origin/<branch> as its
        // start point, not origin/<baseBranch>.
        // apra-fleet-eft.58.1: preflightBeadsHealthGate() now runs strictly
        // BEFORE the branch-ensure loop's first git command, so the log leads
        // with its bd-level probe commands ('bd config get sync.remote --json'
        // + 'bd dolt pull'). Pin that ordering contract (only bd commands may
        // precede the first git command) and anchor the git triplet at the
        // first git index instead of hardcoding index 0.
        // The beads identity precondition's three per-member probes (`bd
        // where --json`, `bd config get sync.remote --json`, `git remote
        // get-url origin`) precede even that gate; skip them first.
        // Exactly three: this is a single-member sprint. The bd/dolt version
        // pin probes (`bd --version`, the fleet-owned dolt probe, then
        // `dolt version`) run before them.
        const IDENTITY_PROBES = ['bd --version', '"$HOME/.apra-fleet/bin/dolt" version', 'dolt version', 'bd where --json', 'bd config get sync.remote --json', 'git remote get-url origin'];
        const identityEnd = IDENTITY_PROBES.length;
        assert.deepStrictEqual(spy.commandLog.slice(0, identityEnd), IDENTITY_PROBES, 'the beads identity probes must open the command log');
        // The backlog member's VCS-credential preflight (ensureVcsAuthFresh,
        // run before its first beads D-pull) resolves the repo with one more
        // `git remote get-url origin`; it is not a branch-ensure git command.
        const PREFLIGHT_PROBE = 'git remote get-url origin';
        // The one-time is_blocked repair after the gate: marker probe, bd
        // recompute-blocked, root-prefix probe, marker exclude and write.
        const isRecompute = (c) => c === BEADS_RECOMPUTE_BLOCKED_COMMAND || c === 'git rev-parse --show-prefix' || c.includes(BEADS_RECOMPUTE_BLOCKED_MARKER);
        const firstGitIdx = spy.commandLog.findIndex((c, i) => i >= identityEnd && /^git /.test(c) && c !== PREFLIGHT_PROBE && !isRecompute(c));
        assert.ok(firstGitIdx >= 0, 'expected at least one git command in the log');
        // The gate lists the work folder for a beads recovery backup an
        // interrupted flattened-remote recovery left behind.
        const LEFTOVER_PROBE = "ls -1A -- '.'";
        for (const pre of spy.commandLog.slice(identityEnd, firstGitIdx)) {
            if (pre === PREFLIGHT_PROBE || pre === LEFTOVER_PROBE || isRecompute(pre)) continue;
            assert.match(
                pre,
                /^bd /,
                `only the beads-health gate's bd commands may precede the first git command, saw: ${pre}`,
            );
        }
        assert.match(spy.commandLog[firstGitIdx], /^git fetch origin develop/);
        assert.match(spy.commandLog[firstGitIdx + 1], /^git fetch origin fleet-sprint\/reach-test\b/);
        // apra-fleet-co4: the branch-fetch succeeded (this spy's git/gh
        // fallback succeeds for any command by default, including the
        // rev-parse local-branch probe), so Ensure Sprint Branch now also
        // compares the local branch's tip against origin/<branch> via two
        // `git merge-base --is-ancestor` checks before ever resetting it --
        // three extra commandLog entries (the rev-parse probe + both
        // merge-base checks) land between the branch fetch and the checkout.
        // Both merge-base checks succeed here too (mocked), so the tip
        // status resolves to 'behind-or-equal' and the normal checkout -B
        // path is unchanged.
        assert.ok(spy.commandLog[firstGitIdx + 2].includes('git rev-parse --verify --quiet refs/heads/fleet-sprint/reach-test'));
        assert.ok(spy.commandLog[firstGitIdx + 3].includes('git merge-base --is-ancestor'));
        assert.ok(spy.commandLog[firstGitIdx + 4].includes('git merge-base --is-ancestor'));
        // Unmerged-index heal probe (one read-only `git ls-files -u`, clean here)
        // sits between the tip comparison and the checkout.
        assert.ok(spy.commandLog[firstGitIdx + 5].includes('git ls-files -u'));
        assert.ok(spy.commandLog[firstGitIdx + 6].includes('git checkout -B fleet-sprint/reach-test origin/fleet-sprint/reach-test'));
        // apra-fleet-eft.64.1: the Publish PR step now resolves+classifies
        // `git remote get-url origin` (isHostedGithubRemote()) between the
        // push and PR creation -- this spy answers it with a hosted GitHub
        // URL (see the `git remote get-url origin` branch above), so the
        // hosted-remote PR-raise path is exercised unchanged, just with one
        // extra command in between.
        // apra-fleet-tfx.8/tfx.8.4: the reverted gh-based `gh pr create` path
        // is gone. raiseVcsPrForMember() dispatches VCSModule's
        // `curl ... /pulls` create-pull-request command -- so the last 3
        // commandLog entries are: push, the classification probe, and the
        // curl POST itself.
        // apra-fleet-3swo.7.6: that tail used to be 4 entries, with a
        // `$HOME/.fleet-git-credential-*` token read between the probe and the
        // curl. The create-PR dispatch now goes through the
        // vcs_credential_exec handoff, which reads and substitutes the
        // credential server-side, so the orchestrator dispatches no
        // credential-read command and the tail is one entry shorter. The
        // retired positional assertion is replaced below by the strictly
        // stronger "no credential read anywhere in the log".
        // raiseVcsPrForMember's `remoteUrlOverride` param (fed with the
        // origin URL the Publish PR step already resolved) makes
        // provisionVcsAuthForMember skip its own internal
        // `git remote get-url origin` re-derivation -- eliminating what
        // used to be a second, redundant classification-shaped probe here.
        // The G-push landed check's read-only reads (member-sync.mjs
        // checkGitPushLanded) follow the push; skip them -- they verify the
        // push, they are not part of the publish sequence pinned here.
        const isLandedCheckRead = (c) => typeof c === 'string' && (c === 'git rev-parse HEAD' || /^git (ls-remote|fetch|rev-list --count) /.test(c));
        // The request-body staging bookkeeping (git-exclude + delete of the
        // staged body) wraps the PR call; it is not part of the pinned tail.
        const last3 = spy.commandLog.filter((c) => !isLandedCheckRead(c) && !isVcsPayloadStagingCommand(c)).slice(-3);
        assert.match(last3[0], /^git push -u origin fleet-sprint\/reach-test/);
        assert.match(last3[1], /^git remote get-url origin\b/);
        assert.match(last3[2], /^curl -sS -X POST\b/);
        assert.ok(last3[2].includes('/pulls'));
        assert.ok(withStagedBody(last3[2]).includes('"base":"develop"'));
        assert.ok(withStagedBody(last3[2]).includes('"head":"fleet-sprint/reach-test"'));
        assert.ok(
            !spy.commandLog.some((c) => typeof c === 'string' && /^\$HOME\/\.fleet-git-credential-/.test(c)),
            'the orchestrator must dispatch no credential-helper read of its own -- vcs_credential_exec performs it server-side',
        );
    });

    test('a malicious issue id is rejected with a validation error and results in ZERO fleet dispatches', async () => {
        const spy = buildSpyFleetApi();
        const workflow = new FleetWorkflow(spy);
        const engine = new WorkflowEngine(workflow);

        await assert.rejects(
            () => engine.executeFile(RUNNER_SCRIPT_PATH, {
                target_issues: ['BD-1; rm -rf ~'],
                members: ['local'],
                branch: 'fleet-sprint/malicious-test',
                base_branch: 'main',
            }, true),
            /Invalid issue id/
        );

        assert.strictEqual(spy.calls.executeCommand, 0, 'expected zero executeCommand dispatches');
        assert.strictEqual(spy.calls.executePrompt, 0, 'expected zero executePrompt dispatches');
    });

    test('a malicious branch name is rejected with a validation error and results in ZERO fleet dispatches', async () => {
        const spy = buildSpyFleetApi();
        const workflow = new FleetWorkflow(spy);
        const engine = new WorkflowEngine(workflow);

        await assert.rejects(
            () => engine.executeFile(RUNNER_SCRIPT_PATH, {
                target_issue: 'bd-1',
                members: ['local'],
                branch: 'sprint; rm -rf ~',
                base_branch: 'main',
            }, true),
            /Invalid branch/
        );

        assert.strictEqual(spy.calls.executeCommand, 0, 'expected zero executeCommand dispatches');
        assert.strictEqual(spy.calls.executePrompt, 0, 'expected zero executePrompt dispatches');
    });

    test('missing required args (no branch/base_branch/members) are rejected with ZERO fleet dispatches', async () => {
        const spy = buildSpyFleetApi();
        const workflow = new FleetWorkflow(spy);
        const engine = new WorkflowEngine(workflow);

        await assert.rejects(
            () => engine.executeFile(RUNNER_SCRIPT_PATH, {
                target_issue: 'bd-1',
            }, true),
            /Missing required arg/
        );

        assert.strictEqual(spy.calls.executeCommand, 0);
        assert.strictEqual(spy.calls.executePrompt, 0);
    });

    test('an unknown arg is rejected with ZERO fleet dispatches', async () => {
        const spy = buildSpyFleetApi();
        const workflow = new FleetWorkflow(spy);
        const engine = new WorkflowEngine(workflow);

        await assert.rejects(
            () => engine.executeFile(RUNNER_SCRIPT_PATH, {
                target_issue: 'bd-1',
                members: ['local'],
                branch: 'fleet-sprint/unknown-arg-test',
                base_branch: 'main',
                totally_bogus: true,
            }, true),
            /Unknown arg\(s\)/
        );

        assert.strictEqual(spy.calls.executeCommand, 0);
        assert.strictEqual(spy.calls.executePrompt, 0);
    });

    // -------------------------------------------------------------------
    // N15 (apra-fleet-unw2.11): a roleMap with mixed-case/whitespace-variant
    // keys dispatches to the mapped member, and the 'orchestrator'
    // pseudo-role is honored WITHOUT being validated against contracts.ROLES.
    // -------------------------------------------------------------------

    test('a mixed-case roleMap key normalizes and dispatches orchestrator-side bd commands to the mapped member', async () => {
        const spy = buildSpyFleetApi();
        const workflow = new FleetWorkflow(spy);
        const engine = new WorkflowEngine(workflow);

        const result = await engine.executeFile(RUNNER_SCRIPT_PATH, {
            target_issue: 'bd-1',
            members: ['local', 'member-x'],
            branch: 'fleet-sprint/rolemap-casing-test',
            base_branch: 'main',
            max_cycles: 1,
            // Mixed casing/whitespace: must resolve identically to the
            // canonical lowercase 'orchestrator' key and route every
            // orchestrator-side BOOKKEEPING `bd` command (bd list/show/
            // update -- the orchestrator's own reads/writes, dispatched via
            // `backlogMember`) to 'member-x'. (git fetch/checkout
            // commands go to the UNION of orchestrator/doer/reviewer pools --
            // see runner.js's branchEnsureMembers/N4 -- so this asserts on
            // the `bd `-prefixed commands specifically.)
            //
            // `bd dolt pull`/`bd dolt push` are deliberately EXCLUDED here
            // (apra-fleet-eft.8.x/9.x, withGitSync()): those are per-member
            // beads-sync brackets around EACH DISPATCHED AGENT's own call
            // (planner/reviewer/deployer/etc.), not orchestrator bookkeeping
            // -- they correctly sync THAT agent's own member (here 'local',
            // since 'planner' etc. have no roleMap entry of their own and
            // fall back to the first physical member), never
            // `backlogMember`. Verified live: every non-dolt `bd `
            // command in this scenario dispatches to 'member-x' as expected;
            // only `bd dolt pull`/`bd dolt push` legitimately go to 'local'.
            roleMap: { '  Orchestrator  ': ['member-x'] },
        }, true);

        assert.strictEqual(result.status, 'success');

        // `bd config get sync.remote` is part of the same per-member D-push
        // bracket (the Issue 31 pre-gate reads the BRACKET member's own
        // sync.remote before deciding whether to push), so it is excluded
        // alongside `bd dolt *` for the same reason.
        // `bd where` is the beads identity precondition's per-member probe
        // (it deliberately runs on EVERY physical member, not just the
        // orchestrator), excluded for the same reason -- as is `bd --version`,
        // the sprint-start version pin probe, which also runs on every member.
        const bdDispatches = orchestratorBdDispatches(spy.dispatchLog);
        assert.ok(bdDispatches.length > 0, 'expected at least one `bd` command() dispatch');
        for (const { command, member_name } of bdDispatches) {
            assert.strictEqual(member_name, 'member-x', `expected command "${command}" to dispatch to 'member-x', got '${member_name}'`);
        }
    });

    // Deprecation warning for the roleMap.orchestrator alias reaches the RUN LOG.
    // The CLI (and therefore the supervisor, whose spawner launches bin/cli.mjs)
    // rewrites the key before the runner sees it, so the runner learns about
    // the alias through args.roleMapWarnings -- exercised here end to end
    // through resolveRoleMapWithWarnings -> buildRunnerArgs -> runner log.
    async function runAndCaptureRoleMapLog(runnerArgs) {
        const spy = buildSpyFleetApi();
        const workflow = new FleetWorkflow(spy);
        const logs = [];
        workflow.on('log', (e) => logs.push(e.msg));
        const engine = new WorkflowEngine(workflow);
        const result = await engine.executeFile(RUNNER_SCRIPT_PATH, {
            target_issue: 'bd-1', members: ['local', 'member-y'], branch: 'fleet-sprint/rolemap-alias-log',
            base_branch: 'main', max_cycles: 1, ...runnerArgs,
        }, true);
        return { result, allLogs: logs, logs: logs.filter((l) => String(l).startsWith('[role-map] WARNING: ')) };
    }

    test('runner logs "backlog: MEMBER (auto-selected: REASON)" when roleMap.backlog is absent, and not when explicit', async () => {
        const auto = await runAndCaptureRoleMapLog({ members: ['local', 'member-y'] });
        const lines = auto.allLogs.filter((l) => /^backlog: /.test(String(l)));
        assert.equal(lines.length, 1, JSON.stringify(auto.allLogs.slice(0, 10)));
        assert.match(lines[0], /^backlog: local \(auto-selected: .+\)$/);
        const explicit = await runAndCaptureRoleMapLog({ members: ['local', 'member-y'], roleMap: { backlog: ['member-y'] } });
        assert.equal(explicit.allLogs.filter((l) => /^backlog: /.test(String(l))).length, 0);
    });

    test('CLI path: --role-map {orchestrator} -> resolveRoleMapWithWarnings -> buildRunnerArgs -> runner logs the deprecation warning', async () => {
        const { roleMap, warnings } = await resolveRoleMapWithWarnings('{"orchestrator":["member-y"]}');
        const cliArgs = buildRunnerArgs({
            targetIssues: ['bd-1'], members: ['local', 'member-y'], branch: 'b', baseBranch: 'main',
            goal: 'P1', maxCycles: 1, requirementsFile: undefined, roleMap, roleMapWarnings: warnings,
        });
        assert.deepStrictEqual(cliArgs.roleMap, { backlog: ['member-y'] });
        const { result, logs } = await runAndCaptureRoleMapLog({ roleMap: cliArgs.roleMap, roleMapWarnings: cliArgs.roleMapWarnings });
        assert.strictEqual(result.status, 'success');
        assert.strictEqual(logs.length, 1, JSON.stringify(logs));
        assert.match(logs[0], /v0.5/);
    });

    test('backlog key alone logs no deprecation warning; direct alias use (bypassing the CLI) logs one', async () => {
        const none = await runAndCaptureRoleMapLog({ roleMap: { backlog: ['member-y'] } });
        assert.strictEqual(none.logs.length, 0);
        const direct = await runAndCaptureRoleMapLog({ roleMap: { orchestrator: ['member-y'] } });
        assert.strictEqual(direct.logs.length, 1);
    });

    test('roleMap: { orchestrator: [...] } (lowercase) is honored for orchestrator-side bd dispatch, with no ROLES/schema validation involved', async () => {
        const spy = buildSpyFleetApi();
        const workflow = new FleetWorkflow(spy);
        const engine = new WorkflowEngine(workflow);

        const result = await engine.executeFile(RUNNER_SCRIPT_PATH, {
            target_issue: 'bd-1',
            members: ['local', 'member-y'],
            branch: 'fleet-sprint/rolemap-orchestrator-test',
            base_branch: 'main',
            max_cycles: 1,
            roleMap: { backlog: ['member-y'] },
        }, true);

        assert.strictEqual(result.status, 'success');

        // `bd dolt pull`/`bd dolt push` excluded -- see the detailed comment
        // in the mixed-case roleMap test above: those are per-member
        // beads-sync brackets around each dispatched agent's own call, not
        // orchestrator bookkeeping, and correctly use that agent's own
        // member rather than `backlogMember`.
        // `bd config get sync.remote` excluded like `bd dolt *` -- part of
        // the per-member D-push bracket (Issue 31 pre-gate), see above.
        // `bd where` (per-member beads identity probe) excluded, see above.
        const bdDispatches = orchestratorBdDispatches(spy.dispatchLog);
        assert.ok(bdDispatches.length > 0, 'expected at least one `bd` command() dispatch');
        for (const { command, member_name } of bdDispatches) {
            assert.strictEqual(member_name, 'member-y', `expected command "${command}" to dispatch to 'member-y', got '${member_name}'`);
        }
        // 'orchestrator' must never surface as a dispatched agent role (it
        // has no packages/apra-fleet-se/apra-pm/agents/*.md definition/schema): confirm no
        // executePrompt() call ever used agent === 'orchestrator'.
        assert.ok(
            spy.promptLog.every((p) => p.agent !== 'orchestrator'),
            'orchestrator must never be dispatched as an agent (it is not a member of contracts.ROLES)'
        );
    });

    test('dispatch_timeout_s: every agent dispatch carries the overridden budget as timeout_s == max_total_s (integ ceiling would be 2x)', async () => {
        // Stabilization Issue 32 (run 15 integ C5): a live-but-silent hung
        // dispatch costs a full dispatch budget before any timer fires
        // (Issue 12: `claude -p` is silent until done, so inactivity ==
        // total runtime). The budget is now an arg so small runs (sandbox
        // canary sprints) can bound that cost. This pins the plumbing:
        // arg -> validateArgs -> every executePrompt's timeout_s/max_total_s.
        const spy = buildSpyFleetApi();
        const workflow = new FleetWorkflow(spy);
        const engine = new WorkflowEngine(workflow);

        const result = await engine.executeFile(RUNNER_SCRIPT_PATH, {
            target_issue: 'bd-1',
            members: ['local'],
            branch: 'fleet-sprint/dispatch-timeout-test',
            base_branch: 'main',
            max_cycles: 1,
            dispatch_timeout_s: 600,
        }, true);

        assert.strictEqual(result.status, 'success');
        assert.ok(spy.promptLog.length > 0, 'expected at least one executePrompt dispatch');
        for (const { agent, timeout_s, max_total_s } of spy.promptLog) {
            assert.strictEqual(timeout_s, 600, `agent '${agent}' dispatched with timeout_s ${timeout_s}, expected 600`);
            assert.ok(
                max_total_s === 600 || max_total_s === 1200,
                `agent '${agent}' dispatched with max_total_s ${max_total_s}, expected 600 (or 1200 for the integ runner)`
            );
        }
    });

    // -------------------------------------------------------------------
    // apra-fleet-eft.6.7 / apra-fleet-eft.89.2: bdListScoped()'s BFS
    // (stabilization fix 3) must recurse through every level of the sprint's
    // target tree, not just one -- a leaf TASK two levels below the
    // sprint's epic (epic -> feature -> task) belongs under Sprint. (The
    // dashboard no longer has a separate project-wide backlog set at all
    // -- apra-fleet-eft.89.2 removed it; backlog exploration is now the
    // supervisor UX's job. See apra-fleet-eft.89.3 for the fuller
    // fleet-sprint-drops-backlog / supervisor-drops-sprint E2E coverage.)
    // -------------------------------------------------------------------

    test('a grandchild task two levels below the sprint epic renders under Sprint (sprintTasks)', async () => {
        const spy = buildSpyFleetApi({
            // bd-1 is the sprint's target epic (never itself returned by
            // `bd list --all`'s BFS -- see the comment above); feat-1 is its
            // direct feature child; task-1 is feat-1's own task child, i.e.
            // a grandchild of bd-1 -- exactly the depth a single-level
            // `bd list --parent` cannot see.
            allBeadsJson: JSON.stringify([
                { id: 'feat-1', parent: 'bd-1', status: 'open', title: 'Feature' },
                { id: 'task-1', parent: 'feat-1', status: 'open', title: 'Task' },
            ]),
            readyJson: JSON.stringify([
                { id: 'task-1', parent: 'feat-1', status: 'open', title: 'Task' },
            ]),
        });
        const workflow = new FleetWorkflow(spy);
        const publishedStates = [];
        workflow.on('state', (evt) => publishedStates.push(evt));
        const engine = new WorkflowEngine(workflow);

        const result = await engine.executeFile(RUNNER_SCRIPT_PATH, {
            target_issue: 'bd-1',
            members: ['local'],
            branch: 'fleet-sprint/dashboard-grandchild-test',
            base_branch: 'main',
            max_cycles: 1,
        }, true);

        assert.strictEqual(result.status, 'success');

        const beadsStates = publishedStates.filter((e) => e.namespace === 'beads');
        assert.ok(beadsStates.length > 0, 'expected at least one publishState("beads", ...) call');
        const lastBeads = beadsStates[beadsStates.length - 1];

        const sprintIds = lastBeads.data.sprintTasks.map((t) => t.id);
        assert.ok(sprintIds.includes('task-1'), `expected grandchild task-1 in sprintTasks, got: ${JSON.stringify(sprintIds)}`);

        // apra-fleet-eft.89.2: updateDashboard() no longer fetches or
        // publishes a project-wide backlog set at all. The removed query was
        // specifically the unscoped `bd list --status="open,deferred,blocked"
        // --json` (formerly BACKLOG_STATUSES) -- distinct from the scoped
        // `--status=... --priority-max=... --limit 0` goal-priority queries
        // elsewhere in runner.js, which are unrelated and still legitimate.
        assert.ok(!('backlogTasks' in lastBeads.data), `expected no backlogTasks key in published beads state, got: ${JSON.stringify(Object.keys(lastBeads.data))}`);
        assert.ok(
            !spy.commandLog.some((c) => c.startsWith('bd list --status="open,deferred,blocked"')),
            'expected updateDashboard() to never issue the removed project-wide backlog query',
        );
    });
});
