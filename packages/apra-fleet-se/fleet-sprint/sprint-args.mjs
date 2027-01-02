// CLI -> runner argument contract for fleet-sprint: the shell-injection-safe
// id/branch validators and the validated shape of `args`
// (apra-fleet-3swo.3.3). Moved verbatim out of runner.js -- runner.js
// re-exports every symbol this region previously exported, so existing
// importers of fleet-sprint/runner.js (including bin/cli.mjs) resolve
// unchanged. This is a move-only extraction: behaviour, validation order and
// error message text are all deliberately unchanged from the pre-move code.
import { normalizeRole, validateCredentialStoreName } from './contracts.mjs';
import { ROLE_KB_MAINTAINER } from './kb-maintainer.mjs';
import { parseExpectedIdentity } from './beads-identity.mjs';
import { resolveBacklogRoleAlias } from './backlog-role.mjs';
import { validateDecisionNotify } from './decision-notify.mjs';
import { resolveTierPolicy, parseTierOverrides } from './tier-policy.mjs';

// ---------------------------------------------------------------------------
// CLI -> runner argument contract
// ---------------------------------------------------------------------------
//
// The canonical, validated shape of `args` (the `context.args` object
// WorkflowEngine.executeFile()/runWithContext() hands to main()). bin/cli.mjs
// must produce args matching this contract; unknown keys and missing required
// keys are both rejected loudly here so CLI/runner drift (a flag added on one
// side and forgotten on the other) fails fast instead of silently no-oping.
//
// Defense in depth: `target_issues`/`target_issue`, `branch`, and
// `base_branch` are validated against deliberately restrictive
// shell-injection-safe patterns here as well as in bin/cli.mjs (which imports
// validateIssueId/validateBranchName from this module -- single source of
// truth), so a malicious id or branch name can never reach a command()
// interpolation even if the CLI layer is bypassed. Validation runs before ANY
// agent()/command() dispatch, so a rejected arg produces zero fleet
// dispatches.

const ISSUE_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
export const BRANCH_NAME_PATTERN = /^[A-Za-z0-9._/-]+$/;
const GOAL_PATTERN = /^P[1-3](\/P[1-3]){0,2}$/;

const KNOWN_ARG_KEYS = new Set([
    'target_issues', 'target_issue', 'members', 'branch', 'base_branch',
    'goal', 'max_cycles', 'requirementsFile', 'roleMap', 'roleMapWarnings', 'budget',
    // Per-dispatch time budget (timeout_s == max_total_s at every dispatch
    // site; integ ceiling = 2x), bounding the cost of a hung dispatch.
    'dispatch_timeout_s',
    // apra-fleet-hzeb.4.2: usage-limit pause/resume budgets. The one
    // CLI-overridable pair for the usage-limit controller (fleet-sprint/
    // usage-limit-controller.mjs); both default from
    // role-policies.mjs's USAGE_LIMIT_BUDGET_DEFAULTS when omitted.
    // `usage_limit_max_wait_s` bounds total wall-clock a single dispatch may
    // stay paused across all reprobes before giving up
    // (UsageLimitWaitExhaustedError); `usage_limit_max_reprobes` bounds the
    // reprobe count independently of elapsed wait.
    'usage_limit_max_wait_s',
    'usage_limit_max_reprobes',
    // The always-on supervisor's base HTTP URL (e.g. http://127.0.0.1:8787).
    // Set by bin/cli.mjs from the FLEET_SE_SERVICE_URL env var the supervisor's
    // spawner injects into each detached child; absent for supervisor-less
    // (single-process/dev/test) runs. When present it enables the cross-sprint
    // coordination layers: the global dolt push mutex, the child-id allocator,
    // and per-bead work-claiming. All three are no-ops without it -- a lone
    // sprint has no sibling to coordinate with.
    'serviceUrl',
    // apra-fleet-5co8.37: this launch's incarnation-unique run identity -- the
    // SAME string the supervisor's reservation ledger keys this sprint by
    // (bin/cli.mjs forwards the supervisor's --run-id, falling back to the
    // branch name for a direct/standalone launch, which is also what cli.mjs
    // reserves members under). Threaded to the deployer so its active-sprints
    // gate can tell this sprint's OWN reservation from a foreign one.
    'run_id',
    // The assignee identity this sprint claims beads as and filters ready work
    // by (`bd update --claim` / `bd ready --assignee`). No CLI flag sets this
    // today (bin/cli.mjs's buildRunnerArgs() does not accept it, and no
    // apra-pm workflow under packages/apra-fleet-se/apra-pm sets it either --
    // both verified by repo-wide search, apra-fleet-3swo.7.13); bead selection
    // falls back to the unassigned `bd list --ready`.
    //
    // PRODUCTIZE-OR-PRUNE DECISION (apra-fleet-3swo.7.13): PRODUCTIZED, not
    // pruned. This is NOT dead code -- it is a fully wired, load-bearing
    // engine capability with no CLI surfacing yet: fleet-sprint/beads-
    // scope.mjs actively rewrites its shared `bd list` query to
    // `--assignee <id>` when this is set (so two sprints working the same
    // beads project never select the same bead), and the doer's develop-phase
    // claiming branch (fleet-sprint/phases/develop.mjs) batches a real
    // `bd update <ids...> --claim --json` and narrows the streak to whatever
    // it actually won. Both are exercised directly against the real functions
    // by test/beads-scope-extraction.test.mjs ("--assignee narrows a filtered
    // read...") and test/claim-beads-batched.test.mjs -- this is the "at
    // least one test exercising it" bar, against the real
    // beadsScopeConfig()/claimBeadsBatched() functions the engine itself
    // calls, not a re-derivation of their logic. Documented in
    // docs/cli-reference.md and docs/fleet-sprint-cli-contract.md. Left
    // without a CLI flag deliberately: it exists for a multi-sprint-on-one-
    // project deployment (the supervisor's own future coordination surface,
    // or a direct WorkflowEngine.executeFile() caller), which is a real
    // invocation path today even with no `--assignee` flag on `fleet-sprint`
    // itself -- see docs/fleet-sprint-cli-contract.md's "Dormant argument
    // audit" section for the full record.
    'assignee',
    // Explicitly skip the once-per-sprint regression pass (launch option:
    // the CLI's --skip-regression, the supervisor's phases.regression:"skip").
    // Never silent: the engine logs it and the sprint report and PR body say
    // "skipped by launch option". The integration-test phase is unaffected.
    'skip_regression',
    // Reviewer KB demotion loop switch: 'on' (default when absent) or 'off'.
    // Off: the reviewer is offered no demotion candidates and no kb_demote is
    // issued. Any other value is rejected loudly (never a silent fallback).
    'kb_demotion_loop',
    // KB switch for this sprint: 'on' (default when absent) or 'off'. Off: the
    // engine skips KNOWLEDGE BANK injection, priming, candidate reads, KB
    // writes and bible commits, and strips the KB steps from the role prompts
    // it sends. Any other value is rejected loudly.
    'kb',
    'tier_policy',
    'tier_overrides',
    // Multi-streak worklist dispatch mode when a develop round has more ready
    // streaks than doers. 'resume' (default): per-streak dispatches that resume
    // the SAME doer session by explicit session id (warm-context carryover,
    // every engine checkpoint kept between streaks). 'batch' (config-gated,
    // overhead-dominated scenarios): one dispatch carries a doer's whole
    // ordered worklist, which REQUIRES a tier-homogeneous worklist.
    // No CLI flag sets this today; only test/programmatic callers pass it.
    //
    // PRODUCTIZE-OR-PRUNE DECISION (apra-fleet-3swo.7.13): PRODUCTIZED. Fully
    // wired (validated here, consumed by fleet-sprint/worklists.mjs's
    // resolveWorklistTierPolicy and the develop-phase worklist packer) and
    // exercised end-to-end through the real WorkflowEngine.executeFile()
    // invocation path by test/mock-sprint-worklist-batch.test.mjs. Documented
    // in docs/cli-reference.md and docs/fleet-sprint-cli-contract.md. See
    // docs/fleet-sprint-cli-contract.md's "Dormant argument audit" section.
    'doer_worklist_mode',
    // Capability opt-in: the doer pool's provider supports changing model on a
    // RESUMED session. Only then may a resumed-sequence worklist carry mixed
    // tiers, each streak dispatching at its own tier; default false falls back
    // to tier-homogeneous grouping. See resolveWorklistTierPolicy() for the
    // capability-check seam.
    // No CLI flag sets this today; only test/programmatic callers pass it.
    //
    // PRODUCTIZE-OR-PRUNE DECISION (apra-fleet-3swo.7.13): PRODUCTIZED. Fully
    // wired and exercised end-to-end through the real
    // WorkflowEngine.executeFile() invocation path by
    // test/mock-sprint-worklist-resume.test.mjs and unit-tested against the
    // real resolveWorklistTierPolicy() by test/worklist-assignment.test.mjs.
    // Documented in docs/cli-reference.md and docs/fleet-sprint-cli-contract.md.
    // See docs/fleet-sprint-cli-contract.md's "Dormant argument audit" section.
    'resume_model_switch',
    // Per-doer effort-point budget for worklist packing (planner.md effort
    // formula units). Default DEFAULT_EFFORT_THRESHOLD.
    // No CLI flag sets this today; only test/programmatic callers pass it.
    'worklist_effort_budget',
    // Engine CI gate arg -- DELIBERATELY NOT WIRED (2026-10-01). ci-gate.mjs
    // runs CI per reviewer dispatch and hands the result to the reviewer; the
    // agreed direction is the opposite (CI never blocks or reaches doer/
    // reviewer loops; the integ-test phase owns CI via one reopenable bead;
    // per-push vs end-of-cycle triggering per project). Until the "fleet-sprint
    // must also utilize CI as a resource for quality" epic (apra-fleet-dv8i)
    // designs that flow, ci_gate is not a known arg, so passing it fails loudly
    // as an unknown arg. The gate module stays in place, unconfigured.
    // 'ci_gate',
    // An optional live `(name, args) => Promise<any>` MCP tool-call function,
    // wired by bin/cli.mjs from its already-connected `mcpClient.callTool`.
    // Consumed by createMemberSessionGuard() to call the fleet's own
    // `stop_prompt` tool before a resume re-dispatch. This is a live function
    // reference, not a JSON-serializable value -- safe only because
    // WorkflowEngine.executeFile() runs runner.js in-process (dynamic
    // `import()`, never across a subprocess boundary). Absent for direct
    // runSprintCycle()/main() test calls, where the guard is a no-op.
    'callTool',
    // An optional live `() => Promise<result>` function, wired by bin/cli.mjs
    // like callTool: ends this sprint's own running prompts. main() calls it
    // when the run was stopped, before the members are released.
    'endPrompts',
    // An optional live `() => Date` clock for the date written into bead
    // notes. No CLI flag sets this; only tests pass it. Absent: the system
    // clock.
    'now',
    // Per-sprint override for the Azure DevOps PAT secret name. When provided, this
    // credential store entry name is used instead of the documented default
    // (azdevops_pat). No CLI flag sets this today; only test/programmatic callers
    // pass it.
    'azdevops_pat_secret_name',
    // The beads identity every member must resolve to (JSON string from
    // `--expect-beads`, env fallback FLEET_SPRINT_EXPECT_BEADS, or an already
    // parsed record from a programmatic caller). Consumed by the
    // verifyBeadsIdentity precondition (beads-identity-check.mjs); absent, the
    // backlog member's own probed identity becomes the expectation.
    'expect_beads',
    // Explicit operator-notification config for a pending NEEDS-DECISION
    // (decision-notify.mjs): JSON string or object { message_member, email,
    // dashboard_url, timeout_s }. Absent: each decision logs a loud
    // 'no channel configured' notification failure; the sprint is unaffected.
    'decision_notify',
    // sprintEvents (optional, live object): the run's one sender of the
    // stalled / crashed / could-not-start message (./sprint-events.mjs).
    // bin/cli.mjs passes it; absent, the runner builds its own.
    'sprintEvents',
    // Optional human-readable sprint name (bin/cli.mjs --sprint-name, set by
    // the supervisor from POST /api/sprints `name`). Shown in the viewer's run
    // title and used in the PR title; absent, both read as before.
    'sprint_name',
]);

/**
 * Validates the raw `--expect-beads` value: a JSON string (the supervisor's
 * serializeExpectedIdentity output) or a plain record. Malformed JSON is a
 * hard arg error; undefined/empty means "no expectation".
 * @param {unknown} raw
 * @returns {object|undefined}
 */
export function validateExpectBeads(raw) {
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (typeof raw !== 'string' && (typeof raw !== 'object' || Array.isArray(raw))) {
        throw new Error('[Arg Contract] Invalid expect_beads: must be a JSON string or an object ({ beadsDir, prefix, syncRemote, repoRemote }).');
    }
    const parsed = parseExpectedIdentity(raw);
    if (!parsed) {
        throw new Error(`[Arg Contract] Invalid expect_beads: not valid JSON (${JSON.stringify(String(raw)).slice(0, 200)}).`);
    }
    if (!parsed.prefix && !parsed.syncRemote && !parsed.repoRemote) {
        throw new Error('[Arg Contract] Invalid expect_beads: must carry at least one of prefix, syncRemote, repoRemote.');
    }
    return parsed;
}

/** Default CI gate timeout (seconds) when ci_gate omits timeout_s. */
export const DEFAULT_CI_GATE_TIMEOUT_S = 3600;
// A workflow file name ("ci.yml") or numeric workflow id -- interpolated into
// a provider REST path, so restrictive by design.
const CI_GATE_WORKFLOW_PATTERN = /^[A-Za-z0-9._-]+$/;

/**
 * Validates the optional ci_gate arg: { workflow: string, timeout_s?: positive
 * integer (default 3600) }. Accepts the object, or its JSON string form (the
 * CLI forwards --ci-gate verbatim). Absent -> undefined (gate not configured).
 * @param {unknown} raw
 * @returns {{ workflow: string, timeoutS: number }|undefined}
 */
export function validateCiGate(raw) {
    if (raw === undefined || raw === null || raw === '') return undefined;
    let value = raw;
    if (typeof raw === 'string') {
        try {
            value = JSON.parse(raw);
        } catch {
            throw new Error(`[Arg Contract] Invalid ci_gate: not valid JSON (${JSON.stringify(raw).slice(0, 200)}). Expected {"workflow": "<workflow file name or id>", "timeout_s": <positive integer>}.`);
        }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('[Arg Contract] Invalid ci_gate: must be an object {"workflow": "<workflow file name or id>", "timeout_s": <positive integer, default 3600>}.');
    }
    const unknown = Object.keys(value).filter((k) => k !== 'workflow' && k !== 'timeout_s');
    if (unknown.length > 0) {
        throw new Error(`[Arg Contract] Invalid ci_gate: unknown key(s) ${unknown.join(', ')}. Known keys: workflow, timeout_s.`);
    }
    const workflow = value.workflow;
    if (typeof workflow !== 'string' || workflow.length === 0 || !CI_GATE_WORKFLOW_PATTERN.test(workflow)) {
        throw new Error(`[Arg Contract] Invalid ci_gate.workflow "${workflow}": required; must be a workflow file name or numeric id matching ${CI_GATE_WORKFLOW_PATTERN}.`);
    }
    const timeoutS = value.timeout_s === undefined ? DEFAULT_CI_GATE_TIMEOUT_S : value.timeout_s;
    if (typeof timeoutS !== 'number' || !Number.isInteger(timeoutS) || timeoutS <= 0) {
        throw new Error(`[Arg Contract] Invalid ci_gate.timeout_s "${timeoutS}": must be a positive integer (seconds).`);
    }
    return { workflow, timeoutS };
}

/**
 * Validates a single issue id against the shell-injection-safe pattern.
 * Throws with a clear message on rejection.
 * @param {unknown} id
 * @returns {string}
 */
export function validateGoal(goal) {
    if (typeof goal !== 'string' || !GOAL_PATTERN.test(goal)) {
        throw new Error(`[Arg Contract] Invalid goal "${goal}": must match ${GOAL_PATTERN} (e.g. 'P1', 'P1/P2', 'P1/P2/P3').`);
    }
    return goal;
}

/** Shared max_cycles check (sprint args and the supervisor launch request). */
export function validateMaxCycles(maxCycles) {
    if (typeof maxCycles !== 'number' || !Number.isInteger(maxCycles) || maxCycles < 1) {
        throw new Error(`[Arg Contract] Invalid max_cycles "${maxCycles}": must be a positive integer.`);
    }
    return maxCycles;
}

/**
 * Shared dispatch_timeout_s check (sprint args, the CLI's --dispatch-timeout-s
 * and the supervisor launch request's dispatchTimeoutS): an integer >= 60
 * (seconds). Floor 60: below that even healthy dispatches cannot complete a
 * single turn.
 */
export function validateDispatchTimeoutS(dispatchTimeoutS) {
    if (typeof dispatchTimeoutS !== 'number' || !Number.isInteger(dispatchTimeoutS) || dispatchTimeoutS < 60) {
        throw new Error(`[Arg Contract] Invalid dispatch_timeout_s "${dispatchTimeoutS}": must be an integer >= 60 (seconds).`);
    }
    return dispatchTimeoutS;
}

/** Shared budget check (sprint args and the supervisor launch request). */
export function validateBudget(budget) {
    if (typeof budget !== 'number' || !Number.isFinite(budget) || budget < 0) {
        throw new Error(`[Arg Contract] Invalid budget "${budget}": must be a non-negative finite number (USD ceiling).`);
    }
    return budget;
}

/** Longest accepted sprint name (after trimming). */
export const SPRINT_NAME_MAX_LENGTH = 80;

/**
 * Validates an optional human-readable sprint name (POST /api/sprints `name`,
 * the CLI's --sprint-name). Returns the trimmed name, or undefined when the
 * value is absent or blank (no name). Rejects a non-string, a name longer than
 * SPRINT_NAME_MAX_LENGTH, and any character outside printable ASCII (space to
 * '~'): the name reaches PR titles, which every provider receives through the
 * same ASCII-safe transport as the rest of the PR text. Also rejects '{' and
 * '}' (the server-side credential handoff substitutes '{{...}}' placeholders
 * anywhere in a dispatched command, and the PR title travels in one) and a
 * leading '-' (the name is a CLI argument value of the spawned child).
 *
 * Self-contained (no module-level references) because the supervisor's
 * launch page embeds this exact function source to validate as the server
 * does.
 * @param {unknown} name
 * @returns {string|undefined}
 */
export function validateSprintName(name) {
    var max = 80;
    if (name === undefined || name === null) return undefined;
    if (typeof name !== 'string') {
        throw new Error('[Arg Contract] Invalid sprint name: must be a string.');
    }
    var trimmed = name.trim();
    if (trimmed.length === 0) return undefined;
    if (trimmed.length > max) {
        throw new Error('[Arg Contract] Invalid sprint name: at most ' + max + ' characters, got ' + trimmed.length + '.');
    }
    if (!/^[ -~]+$/.test(trimmed)) {
        throw new Error('[Arg Contract] Invalid sprint name: printable ASCII characters only (letters, digits, spaces and punctuation).');
    }
    if (/[{}]/.test(trimmed)) {
        throw new Error("[Arg Contract] Invalid sprint name: '{' and '}' are not allowed.");
    }
    if (trimmed.charAt(0) === '-') {
        throw new Error("[Arg Contract] Invalid sprint name: must not start with '-'.");
    }
    return trimmed;
}

export function validateIssueId(id) {
    if (typeof id !== 'string' || id.length === 0 || !ISSUE_ID_PATTERN.test(id)) {
        throw new Error(`[Arg Contract] Invalid issue id "${id}": must match ${ISSUE_ID_PATTERN} (letters, digits, '.', '_', '-' only).`);
    }
    return id;
}

/**
 * Validates a git branch name (sprint `branch` / `base_branch`) against a
 * shell-injection-safe pattern before it is ever interpolated into a
 * git/gh command() string.
 * @param {unknown} name
 * @param {string} label - human-readable arg name, used in the error message
 * @returns {string}
 */
export function validateBranchName(name, label) {
    if (typeof name !== 'string' || name.length === 0 || !BRANCH_NAME_PATTERN.test(name)) {
        throw new Error(`[Arg Contract] Invalid ${label} "${name}": must match ${BRANCH_NAME_PATTERN} (letters, digits, '.', '_', '-', '/' only).`);
    }
    return name;
}

// Strip the ref prefixes a caller may legitimately pass for the same branch
// (refs/heads/<b>, origin/<b>, refs/remotes/origin/<b>) so "main",
// "origin/main" and "refs/heads/main" all compare equal. Compared
// case-insensitively: a pair differing only in case is never a legitimate
// sprint (case-insensitive filesystems and hosts treat them as one branch).
export function normalizeBranchForCompare(name) {
    let n = String(name).toLowerCase();
    for (const prefix of ['refs/remotes/origin/', 'refs/heads/', 'origin/']) {
        if (n.startsWith(prefix)) { n = n.slice(prefix.length); break; }
    }
    return n;
}

/**
 * Rejects a sprint whose working branch is its base branch (GitHub #613):
 * the review range base..branch would be empty, doer commits would land
 * directly on the base, and the closing PR could never be opened (head ==
 * base). Shared by validateArgs, bin/cli.mjs and the supervisor launch API so
 * every entry point refuses the same pairs with the same message.
 *
 * @param {string} branch
 * @param {string} base
 */
export function validateBranchPair(branch, base) {
    if (typeof branch !== 'string' || typeof base !== 'string') return;
    if (normalizeBranchForCompare(branch) === normalizeBranchForCompare(base)) {
        throw new Error(`[Arg Contract] Invalid branch "${branch}": must differ from base_branch "${base}" (the sprint works on its own branch and opens a PR into the base).`);
    }
}

/**
 * Validates and normalizes the args object passed into main(context).
 * Rejects unknown keys and missing/malformed required keys loudly.
 *
 * @param {any} args
 * @returns {{
 *   targetIssues: string[], members: string[], branch: string,
 *   baseBranch: string, goal: string, maxCycles: number,
 *   requirementsFile: string|undefined, roleMap: object|undefined,
 *   budget: number|undefined
 * }}
 */
export function validateArgs(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error('[Arg Contract] args must be an object.');
    }

    const unknown = Object.keys(args).filter((k) => !KNOWN_ARG_KEYS.has(k));
    if (unknown.length > 0) {
        throw new Error(`[Arg Contract] Unknown arg(s): ${unknown.join(', ')}. Known args: ${[...KNOWN_ARG_KEYS].join(', ')}.`);
    }

    // --- target issues: target_issues[] (preferred) or legacy single target_issue ---
    let targetIssues;
    if (Array.isArray(args.target_issues)) {
        targetIssues = args.target_issues;
    } else if (typeof args.target_issue === 'string') {
        targetIssues = [args.target_issue];
    } else {
        throw new Error('[Arg Contract] Missing required arg: target_issues (non-empty array) or target_issue (string).');
    }
    if (targetIssues.length === 0) {
        throw new Error('[Arg Contract] target_issues must be a non-empty array.');
    }
    targetIssues.forEach(validateIssueId);

    // --- members ---
    if (!Array.isArray(args.members) || args.members.length === 0) {
        throw new Error('[Arg Contract] Missing required arg: members (non-empty array of member ids/names).');
    }
    args.members.forEach((m) => {
        if (typeof m !== 'string' || m.length === 0) {
            throw new Error(`[Arg Contract] Invalid member entry "${m}": must be a non-empty string.`);
        }
    });

    // --- branch / base_branch (required; also the git/PR target) ---
    if (typeof args.branch !== 'string' || args.branch.length === 0) {
        throw new Error('[Arg Contract] Missing required arg: branch (sprint branch name).');
    }
    validateBranchName(args.branch, 'branch');

    if (typeof args.base_branch !== 'string' || args.base_branch.length === 0) {
        throw new Error('[Arg Contract] Missing required arg: base_branch (branch the sprint branch is created from and the PR targets).');
    }
    validateBranchName(args.base_branch, 'base_branch');
    validateBranchPair(args.branch, args.base_branch);

    // --- goal (optional, default 'P1/P2'; the priority band this sprint aims
    // to clear, consumed by the exit-condition logic) ---
    const goal = args.goal === undefined ? 'P1/P2' : validateGoal(args.goal);
    const sprintName = validateSprintName(args.sprint_name);

    // --- max_cycles (optional, default 5) ---
    const maxCycles = args.max_cycles === undefined ? 5 : validateMaxCycles(args.max_cycles);

    // --- requirementsFile (optional) ---
    if (args.requirementsFile !== undefined && (typeof args.requirementsFile !== 'string' || args.requirementsFile.length === 0)) {
        throw new Error('[Arg Contract] Invalid requirementsFile: must be a non-empty string path.');
    }

    // --- roleMap (optional; consumed by getMemberForRole/getMembersForRole below) ---
    if (args.roleMap !== undefined && (typeof args.roleMap !== 'object' || args.roleMap === null || Array.isArray(args.roleMap))) {
        throw new Error('[Arg Contract] Invalid roleMap: must be an object mapping role -> member[].');
    }
    // This is the SINGLE normalization point for roleMap keys: every key is
    // put through normalizeRole() (trim + lowercase) here, so any casing or
    // whitespace variant resolves to its canonical form and downstream readers
    // (getMemberForRole/getMembersForRole) may assume normalized keys and must
    // never re-read `args.roleMap` directly. Two differently-cased input keys
    // that normalize to the same key are rejected loudly (ambiguous authorial
    // intent) rather than one silently clobbering the other.
    let normalizedRoleMap;
    if (args.roleMap !== undefined) {
        normalizedRoleMap = {};
        for (const [rawKey, value] of Object.entries(args.roleMap)) {
            const key = normalizeRole(rawKey);
            if (Object.prototype.hasOwnProperty.call(normalizedRoleMap, key)) {
                throw new Error(
                    `[Arg Contract] Invalid roleMap: key "${rawKey}" normalizes to "${key}", which collides with ` +
                    `another key already present in roleMap. Use a single casing/whitespace variant per role.`
                );
            }
            normalizedRoleMap[key] = value;
        }
        // kb_maintainer is an accepted roleMap key but NOT a dispatched role:
        // it names the member(s) that receive every KB write for their own
        // repository (kb-maintainer.mjs). Its members must be sprint members,
        // since selection probes them through the sprint's member access.
        if (Object.prototype.hasOwnProperty.call(normalizedRoleMap, ROLE_KB_MAINTAINER)) {
            const list = normalizedRoleMap[ROLE_KB_MAINTAINER];
            if (!Array.isArray(list) || list.some((m) => typeof m !== 'string' || m.length === 0)) {
                throw new Error(`[Arg Contract] Invalid roleMap.${ROLE_KB_MAINTAINER}: must be an array of non-empty member names.`);
            }
            const stray = list.filter((m) => !args.members.includes(m));
            if (stray.length > 0) {
                const quoted = stray.map((m) => '"' + m + '"').join(', ');
                throw new Error(`[Arg Contract] Invalid roleMap.${ROLE_KB_MAINTAINER}: ${quoted} not in members.`);
            }
        }
    }
    // Backlog-role alias: the deprecated 'orchestrator' key is folded into
    // 'backlog' here (downstream readers only ever see 'backlog'); a conflict
    // is an arg-contract error. Warnings -- plus any the CLI already collected
    // (args.roleMapWarnings, since the CLI rewrites the key before the runner
    // sees it) -- are surfaced on the validated object for the runner to log.
    const roleMapWarnings = [];
    if (normalizedRoleMap !== undefined) {
        try {
            const resolved = resolveBacklogRoleAlias(normalizedRoleMap);
            normalizedRoleMap = resolved.roleMap;
            roleMapWarnings.push(...resolved.warnings);
        } catch (err) {
            throw new Error(`[Arg Contract] Invalid roleMap: ${err.message}`);
        }
    }
    if (Array.isArray(args.roleMapWarnings)) {
        for (const w of args.roleMapWarnings) {
            if (typeof w === 'string' && !roleMapWarnings.includes(w)) roleMapWarnings.push(w);
        }
    }

    // --- budget (optional) -----------------------------------------------
    // A USD ceiling for this run's total estimated spend. When provided,
    // main() sets `context.budget.total` to this value BEFORE any dispatch, so
    // `agent()`'s budget-exceeded check can actually fire. Omitted,
    // `context.budget.total` stays `null` (unlimited).
    if (args.budget !== undefined) validateBudget(args.budget);

    // --- run_id (optional) -------------------------------------------------
    // Free-form supervisor-generated identity; only its shape is checked here.
    if (args.run_id !== undefined && (typeof args.run_id !== 'string' || args.run_id.length === 0)) {
        throw new Error('[Arg Contract] Invalid run_id: must be a non-empty string.');
    }

    // --- serviceUrl (optional) --------------------------------------------
    // The always-on supervisor's base HTTP URL. Validated as an http(s) URL so
    // a malformed value fails fast rather than silently disabling the
    // cross-sprint coordination layers or, worse, being interpolated somewhere
    // unsafe. Omitted (single-process/dev/test): the coordination layers stay
    // dormant (a lone sprint has no sibling to serialize against).
    if (args.serviceUrl !== undefined) {
        if (typeof args.serviceUrl !== 'string' || args.serviceUrl.length === 0) {
            throw new Error('[Arg Contract] Invalid serviceUrl: must be a non-empty http(s) URL string.');
        }
        let parsed;
        try {
            parsed = new URL(args.serviceUrl);
        } catch {
            throw new Error(`[Arg Contract] Invalid serviceUrl "${args.serviceUrl}": must be a valid http(s) URL.`);
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error(`[Arg Contract] Invalid serviceUrl "${args.serviceUrl}": must use the http: or https: scheme.`);
        }
    }

    // --- assignee (optional) ----------------------------------------------
    // The work-claiming identity. Constrained to a shell-injection-safe pattern
    // because it is interpolated into `bd update --claim` / `bd ready
    // --assignee` command strings, matching the same defense-in-depth posture
    // as issue ids and branch names above.
    if (args.assignee !== undefined) {
        if (typeof args.assignee !== 'string' || args.assignee.length === 0 || !ISSUE_ID_PATTERN.test(args.assignee)) {
            throw new Error(`[Arg Contract] Invalid assignee "${args.assignee}": must match ${ISSUE_ID_PATTERN} (letters, digits, '.', '_', '-' only).`);
        }
    }

    // --- dispatch_timeout_s (optional, default 9000 = 150min/2.5h) ---------
    // Per-dispatch time budget in seconds. This value is used to derive two
    // distinct dispatched parameters sent to execute_prompt: timeout_s (the
    // inactivity detector baseline, clamped to a maximum to prevent one run's
    // budget from disabling stall detection entirely) and max_total_s (the full
    // dispatch timeout, unclamped). These two are no longer equal: timeout_s
    // drives the StallDetector's per-dispatch threshold for every provider; it
    // ALSO drives the exec-channel rolling timer for Codex, Copilot, and
    // OpenCode. Claude and AGY instead take their exec-level ceiling from
    // max_total_s (falling back to a never-binds constant if max_total_s is
    // absent), so they do not falsely kill a dispatch while a long silent tool
    // call is legitimately being processed. Raised from the earlier 3600s
    // default: an hour was tight enough to misclassify a slow-but-alive turn
    // (a large diff, a chatty tool loop) as a stall, which is a false positive,
    // not the genuine-hang protection this timer exists for. Lowering it still
    // bounds the cost of a live-but-silent member hang, which no timer can
    // otherwise distinguish from work. Floor 60: below that even healthy
    // dispatches cannot complete a single turn. The integ-test dispatch
    // ceiling is 2x this value and the regression-test ceiling is 3x, since
    // those suites legitimately run past one budget.
    const dispatchTimeoutS = args.dispatch_timeout_s === undefined ? 9000 : validateDispatchTimeoutS(args.dispatch_timeout_s);

    // --- doer_worklist_mode (optional, default 'resume') -------------------
    // 'resume' walks a doer's worklist as a resumed sequence of dispatches;
    // 'batch' hands the whole ordered worklist over in a single dispatch.
    const doerWorklistMode = args.doer_worklist_mode === undefined ? 'resume' : args.doer_worklist_mode;
    if (doerWorklistMode !== 'resume' && doerWorklistMode !== 'batch') {
        throw new Error(`[Arg Contract] Invalid doer_worklist_mode "${doerWorklistMode}": must be 'resume' (default) or 'batch'.`);
    }

    // --- kb_demotion_loop (optional, default 'on') ---------------------------
    const kbDemotionLoop = args.kb_demotion_loop === undefined ? 'on' : args.kb_demotion_loop;
    if (kbDemotionLoop !== 'on' && kbDemotionLoop !== 'off') {
        throw new Error(`[Arg Contract] Invalid kb_demotion_loop ${JSON.stringify(kbDemotionLoop)}: must be 'on' (default) or 'off'.`);
    }

    // --- kb (optional, default 'on') -----------------------------------------
    const kb = args.kb === undefined ? 'on' : args.kb;
    if (kb !== 'on' && kb !== 'off') {
        throw new Error(`[Arg Contract] Invalid kb ${JSON.stringify(kb)}: must be 'on' (default) or 'off'.`);
    }

    // --- tier_policy / tier_overrides (optional, default balanced) -----------
    // Validated by resolveTierPolicy; the resolved policy is exposed as
    // tierPolicy. tier_overrides is an object or a JSON string of one.
    const tierOverrides = parseTierOverrides(args.tier_overrides);
    const tierPolicy = resolveTierPolicy(args.tier_policy, tierOverrides);

    // --- skip_regression (optional, default false) -------------------------
    const skipRegression = args.skip_regression === undefined ? false : args.skip_regression;
    if (typeof skipRegression !== 'boolean') {
        throw new Error(`[Arg Contract] Invalid skip_regression "${skipRegression}": must be a boolean.`);
    }

    // --- resume_model_switch (optional, default false) ---------------------
    const resumeModelSwitch = args.resume_model_switch === undefined ? false : args.resume_model_switch;
    if (typeof resumeModelSwitch !== 'boolean') {
        throw new Error(`[Arg Contract] Invalid resume_model_switch "${resumeModelSwitch}": must be a boolean.`);
    }

    // --- worklist_effort_budget (optional) ---------------------------------
    if (args.worklist_effort_budget !== undefined
        && (typeof args.worklist_effort_budget !== 'number'
            || !Number.isFinite(args.worklist_effort_budget)
            || args.worklist_effort_budget <= 0)) {
        throw new Error(`[Arg Contract] Invalid worklist_effort_budget "${args.worklist_effort_budget}": must be a positive finite number (effort points).`);
    }

    // --- usage_limit_max_wait_s (optional) ---------------------------------
    // Total wall-clock seconds a single dispatch may stay paused across all
    // usage-limit reprobes before the controller gives up
    // (UsageLimitWaitExhaustedError -> typed sprint abort). Omitted, the
    // controller uses role-policies.mjs's USAGE_LIMIT_BUDGET_DEFAULTS. Floor
    // 60: a usage-limit window shorter than the minimum single wait is not a
    // meaningful budget.
    if (args.usage_limit_max_wait_s !== undefined
        && (typeof args.usage_limit_max_wait_s !== 'number'
            || !Number.isInteger(args.usage_limit_max_wait_s)
            || args.usage_limit_max_wait_s < 60)) {
        throw new Error(`[Arg Contract] Invalid usage_limit_max_wait_s "${args.usage_limit_max_wait_s}": must be an integer >= 60 (seconds).`);
    }

    // --- usage_limit_max_reprobes (optional) -------------------------------
    // Maximum reprobe attempts before the controller gives up, independent of
    // elapsed wait. Omitted, the controller uses USAGE_LIMIT_BUDGET_DEFAULTS.
    if (args.usage_limit_max_reprobes !== undefined
        && (typeof args.usage_limit_max_reprobes !== 'number'
            || !Number.isInteger(args.usage_limit_max_reprobes)
            || args.usage_limit_max_reprobes < 1)) {
        throw new Error(`[Arg Contract] Invalid usage_limit_max_reprobes "${args.usage_limit_max_reprobes}": must be an integer >= 1.`);
    }

    // --- azdevops_pat_secret_name (optional) --------------------------------
    // Override for the default Azure DevOps PAT secret name. When provided, this
    // credential store entry name is used instead of the documented default
    // (azdevops_pat). Validated as a credential-store name at contract-validation
    // time, not mid-sprint, so invalid values fail fast and clearly.
    if (args.azdevops_pat_secret_name !== undefined) {
        validateCredentialStoreName(args.azdevops_pat_secret_name, 'azdevops_pat_secret_name');
    }

    // --- expect_beads (optional) ------------------------------------------
    const expectBeads = validateExpectBeads(args.expect_beads);

    const decisionNotify = validateDecisionNotify(args.decision_notify);

    // --- ci_gate: NOT WIRED (see the KNOWN_ARG_KEYS note; apra-fleet-dv8i) ---
    // const ciGate = validateCiGate(args.ci_gate);
    const ciGate = undefined;

    return {
        targetIssues,
        members: args.members,
        branch: args.branch,
        baseBranch: args.base_branch,
        goal,
        maxCycles,
        requirementsFile: args.requirementsFile,
        roleMap: normalizedRoleMap,
        roleMapWarnings,
        budget: args.budget,
        serviceUrl: args.serviceUrl,
        runId: args.run_id,
        assignee: args.assignee,
        dispatchTimeoutS,
        azdevopsPatSecretName: args.azdevops_pat_secret_name,
        doerWorklistMode,
        resumeModelSwitch,
        skipRegression,
        kbDemotionLoop,
        kb,
        tierPolicy,
        tierOverrides,
        worklistEffortBudget: args.worklist_effort_budget,
        usageLimitMaxWaitS: args.usage_limit_max_wait_s,
        usageLimitMaxReprobes: args.usage_limit_max_reprobes,
        expectBeads,
        decisionNotify,
        ciGate,
        sprintName,
    };
}
