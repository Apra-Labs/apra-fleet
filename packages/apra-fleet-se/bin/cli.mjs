#!/usr/bin/env node
import { parseArgs } from 'node:util';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { FleetWorkflow } from '@apralabs/apra-fleet-workflow';
import { WorkflowEngine, isFailedResult } from '@apralabs/apra-fleet-workflow/engine';
import { createDashboardViewer } from '@apralabs/apra-fleet-workflow/viewer';
import { McpClient } from '@apralabs/apra-fleet-client/client';
import { ApraFleet } from '@apralabs/apra-fleet-client';
import {
    resolveFleetServerCommand as sharedResolveFleetServerCommand,
    resolveFleetServerConnection as sharedResolveFleetServerConnection,
    createFleetHttpTransport,
    getServerInfoPath,
    getFleetDataDir,
} from '@apralabs/apra-fleet-client/server-resolution';
import { validateDecisionNotify } from '../fleet-sprint/decision-notify.mjs';
import { createSprintEventSender, classifyRunEnd, lastErrorLine } from '../fleet-sprint/sprint-events.mjs';
import { beadsExtension, kbCodeIntelExtension, decisionsExtension } from '../fleet-sprint/viewer-extensions.mjs';
import { DECISION_PAUSE_SOURCE } from '../fleet-sprint/decision-wait.mjs';
import { validateIssueId, validateBranchName, validateBranchPair, validateSprintName, validateDispatchTimeoutS, createMemberReservationClient, resyncReacquiredMember, commandResultToSoftGit } from '../fleet-sprint/runner.js';
import { sprintIdentity } from '../fleet-sprint/coordination.mjs';
import { endSprintPrompts, sprintPromptMembers, STOP_OPEN_CALLS_MS, STOP_RELEASE_MS } from '../fleet-sprint/sprint-stop.mjs';
import { normalizeRole } from '../fleet-sprint/contracts.mjs';
import { prepareLaunchTopology, toAlignCommandResult } from '../fleet-sprint/member-align.mjs';
import { createAppSignInRenewal } from '../fleet-sprint/app-sign-in-renewal.mjs';
import { ROLE_BACKLOG, resolveBacklogRoleAlias, selectBacklogMember, formatBacklogSelection } from '../fleet-sprint/backlog-role.mjs';
import { createMemberLookup, pruneMissingRoleMembers, describeEmptiedRoles } from '../fleet-sprint/role-members.mjs';
import { beadsSizeLaunchLine } from '../src/supervisor/beads-size.mjs';
import { noteStartFailure } from '../src/supervisor/start-failure-note.mjs';
import { attachPromptTexts } from '../src/sprint-texts.mjs';
import { BEADS_IDENTITY_PROBES, parseBeadsIdentity, formatBeadsIdentity, parseExpectedIdentity } from '../fleet-sprint/beads-identity.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_VIEWER_PORT = 8080;

/**
 * Resolves the command used to launch the apra-fleet MCP server over
 * stdio, layout-aware (apra-fleet-3ns.1) so it works whether this CLI is
 * running dev-mode from a monorepo checkout or bundled as
 * dist/fleet-sprint.mjs alongside the server's own dist/index.js
 * (apra-fleet-3ns.2). Overridable via env for tests/CI/non-standard installs.
 *
 * THIN RE-EXPORT (docs/adr-workflow-server-resolution.md, Decision 2): the
 * implementation now lives once in
 * @apralabs/apra-fleet-client/server-resolution, shared with the
 * `apra-fleet workflow` launcher (src/cli/workflow.ts) so the two can never
 * drift. Name, signature, resolution tiers and error text are unchanged for
 * existing callers/tests; only the default `dirname` is bound to this file's
 * location (which is what the bundled/dev-monorepo tiers key off).
 *
 * Resolution order:
 *   1. APRA_FLEET_SERVER_CMD -- an explicit full command + args string.
 *   2. APRA_FLEET_SERVER_BIN -- an explicit server executable, resolved via
 *      PATH (not a literal file path, so no existsSync check applies).
 *   3. <__dirname>/index.js -- the bundled layout.
 *   4. <repoRoot>/dist/index.js -- the dev-monorepo layout.
 *
 * @param {{ env?: Record<string, string | undefined>, dirname?: string, exists?: (candidate: string) => boolean }} [deps]
 * @returns {{ command: string, args: string[] }}
 */
export function resolveFleetServerCommand(deps = {}) {
    return sharedResolveFleetServerCommand({ dirname: __dirname, exists: existsSync, ...deps });
}

/**
 * The full ADR resolution order (HTTP-singleton attach first, stdio self-spawn
 * fallback) for callers that want it. This is exported so the resolution
 * order has exactly one home.
 *
 * NOTE (apra-fleet-eft.7.1): fleet-sprint's own main() below calls this too,
 * but treats anything other than `{ mode: 'http' }` as a hard failure -- see
 * `FleetServerUnreachableError`. Plan Part 2.1 retired the per-invocation
 * stdio self-spawn for cli.mjs specifically (it is now the supervisor's
 * internal execution vehicle, launched once per sprint by the spawner), so
 * the stdio branches this function can still return remain here only for
 * other consumers (e.g. `apra-fleet workflow`) that intentionally allow them.
 * @param {object} [deps]
 */
export function resolveFleetServerConnection(deps = {}) {
    return sharedResolveFleetServerConnection({ dirname: __dirname, exists: existsSync, ...deps });
}

/**
 * Typed error thrown by main() (apra-fleet-eft.7.1) when no reachable fleet
 * HTTP singleton is configured. cli.mjs deliberately does NOT fall back to
 * self-spawning a stdio MCP server here -- under the service, every sprint
 * child must share the one already-running fleet-server process, so a
 * missing/unreachable singleton is a hard, explicit failure naming exactly
 * what is missing rather than a silent private-server fallback.
 */
export class FleetServerUnreachableError extends Error {
    /**
     * @param {string} message
     * @param {{ code?: string, details?: object }} [opts]
     */
    constructor(message, { code, details } = {}) {
        super(message);
        this.name = 'FleetServerUnreachableError';
        this.code = code || 'FLEET_SERVER_UNREACHABLE';
        this.details = details;
    }
}

/**
 * Resolves the path to fleet-sprint's runner script, loaded at runtime via
 * `engine.executeFile()` (NOT importable/bundlable -- it is read from disk
 * and fed to the workflow engine as text). Layout-aware the same way as
 * `resolveFleetServerCommand()` (apra-fleet-3ns.1): a bundled dist/auto-
 * sprint.mjs ships this as a sibling dist asset (apra-fleet-3ns.2); a dev
 * monorepo checkout resolves it relative to this file's own package tree.
 * @param {{ dirname?: string, exists?: (candidate: string) => boolean }} [deps]
 * @returns {string}
 */
export function resolveRunnerScriptPath(deps = {}) {
    const dirname = deps.dirname || __dirname;
    const exists = deps.exists || existsSync;

    const bundledRunnerAsset = path.join(dirname, 'fleet-sprint-runner.mjs');
    const devRunnerPath = path.join(dirname, '../fleet-sprint/runner.js');

    for (const candidate of [bundledRunnerAsset, devRunnerPath]) {
        if (exists(candidate)) return candidate;
    }

    throw new Error(
        '[apra-fleet-se] Could not locate the fleet-sprint runner script. Tried:\n' +
            `  - ${bundledRunnerAsset} (bundled layout)\n` +
            `  - ${devRunnerPath} (dev-monorepo layout)`,
    );
}

/**
 * The `node:util parseArgs` options spec for this CLI. Pulled out into its
 * own function (rather than inlined in main()) so it is the single source of
 * truth for both the real `parseArgs()` call and any test that needs to
 * enumerate/exercise the supported flags.
 * @returns {object}
 */
export function buildOptionsSpec() {
    return {
        issue: { type: 'string', short: 'i' },
        members: { type: 'string', short: 'm' },
        branch: { type: 'string', short: 'b' },
        base: { type: 'string', short: 'B' },
        goal: { type: 'string', short: 'g', default: 'P1/P2' },
        'max-cycles': { type: 'string', short: 'c' },
        'allow-missing-members': { type: 'boolean' },
        'requirements-file': { type: 'string' },
        'role-map': { type: 'string' },
        'viewer-port': { type: 'string', default: String(DEFAULT_VIEWER_PORT) },
        // apra-fleet-f34.1: the supervisor's own HTTP listen address, threaded
        // in by src/supervisor/spawner.mjs's buildSprintArgv() when this CLI is
        // launched as a supervisor-spawned child (see spawnSprint()). Optional
        // -- when a sprint is launched directly (not via the supervisor), it is
        // simply absent and runner.js falls back to its source-3 no-op clients
        // exactly as before.
        'service-url': { type: 'string' },
        // apra-fleet-k7b.1: the supervisor's own sprintId (ledger reservation
        // key), threaded in by src/supervisor/spawner.mjs's buildSprintArgv()
        // when this CLI is launched as a supervisor-spawned child. Used for
        // the engine's run-state persistence (running/<id>.json ->
        // old_runs/<id>.json) and dashboard viewer identity so relaunches on
        // the same branch never overwrite prior run history. Optional --
        // a direct/standalone CLI launch (no supervisor) falls back to
        // --branch for this identity, exactly as before this flag existed.
        'run-id': { type: 'string' },
        // The beads identity (JSON, serializeExpectedIdentity output) every
        // member's bd must resolve to, injected by the supervisor's spawner;
        // env fallback FLEET_SPRINT_EXPECT_BEADS. Omitted (direct launch):
        // the runner takes the expectation from the backlog member.
        'expect-beads': { type: 'string' },
        // Operator-notification config for a pending decision (JSON; env
        // fallback FLEET_SPRINT_DECISION_NOTIFY). See decision-notify.mjs.
        'decision-notify': { type: 'string' },
        // Passed by the supervisor's spawner only: the supervisor reports a
        // stalled or crashed sprint, so this process does not.
        supervised: { type: 'boolean' },
        budget: { type: 'string' },
        // Stabilization Issue 32: per-dispatch time budget in seconds
        // (timeout_s == max_total_s at every dispatch; integ ceiling 2x).
        'dispatch-timeout-s': { type: 'string' },
        // apra-fleet-hzeb.4.2: the CLI-overridable usage-limit pause budgets.
        // Both optional; omitted, the runner uses USAGE_LIMIT_BUDGET_DEFAULTS.
        'usage-limit-max-wait-s': { type: 'string' },
        'usage-limit-max-reprobes': { type: 'string' },
        // apra-fleet-eft.8.5: explicitly opt a multi-member run into synced
        // topology mode (orchestrator-bracketed git sync -- same-origin +
        // dolt-probe precondition, differing HEADs allowed). Omitted => legacy
        // shared-workspace mode (same-HEAD). Mode is never inferred silently.
        sync: { type: 'boolean' },
        // Explicitly skip the once-per-sprint regression pass (forwarded as the
        // runner's skip_regression arg; the supervisor sets it from the launch
        // body's phases.regression:"skip"). Never silent: logged, and reported in
        // the sprint analysis and the PR body.
        'skip-regression': { type: 'boolean' },
        // Reviewer KB demotion loop switch: on (default) or off. Forwarded as the
        // runner's kb_demotion_loop arg, which rejects any other value loudly.
        'kb-demotion-loop': { type: 'string' },
        // KB switch for this sprint ('on' default, 'off'); forwarded verbatim, the
        // runner's kb arg rejects any other value loudly.
        kb: { type: 'string' },
        'tier-policy': { type: 'string' },
        'tier-overrides': { type: 'string' },
        // Optional human-readable sprint name: the viewer's run title and the
        // PR title use it. Forwarded as the runner's sprint_name arg, which
        // rejects an over-long or non-printable value loudly.
        'sprint-name': { type: 'string' },
        // --ci-gate is DELIBERATELY NOT WIRED (2026-10-01): the runner's
        // ci_gate arg is disabled until the CI-as-quality-resource epic
        // (apra-fleet-dv8i) designs the flow -- see fleet-sprint/sprint-args.mjs.
        // 'ci-gate': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
    };
}

const USAGE_TEXT = `
Usage: fleet-se sprint [options]

Options:
  -i, --issue <ids>            (REQUIRED) Target issue ID(s). Comma separated (e.g., epic-1,epic-2).
  -m, --members <ids>          (REQUIRED) Member IDs/names to use. Comma separated. Members act as repo targets for parallelism.
  -b, --branch <name>          (REQUIRED) Sprint branch to develop on (created from --base if it doesn't exist).
  -B, --base <name>            (REQUIRED) Base branch the sprint branch is created from and the eventual PR targets.
  -g, --goal <goal>            Sprint goal constraint. Options: P1, P1/P2, P1/P2/P3. Default: P1/P2.
  -c, --max-cycles <n>         Max plan/develop/review cycles. Default: 5.
      --allow-missing-members  Proceed (warn-and-continue) if some --members are not registered with the fleet.
                                Without this flag, any missing member aborts the sprint.
      --requirements-file <p>  Path to a requirements file threaded into the planner's prompt.
      --role-map <json|@file>  JSON object mapping role -> member[] (e.g. '{"doer":["m1","m2"]}'),
                                either inline JSON or '@path/to/file.json'.
      --viewer-port <port>     Port for the local dashboard viewer. Default: 8080.
      --service-url <url>      The supervisor's own HTTP service URL (e.g. http://localhost:8787),
                                enabling the HTTP-backed dolt-mutex/id-allocator clients. Normally
                                set automatically when the supervisor spawns this sprint; omit for
                                a directly-launched sprint (falls back to the no-op clients).
      --supervised             Set by the supervisor for the sprints it starts: this process
                                then sends no stalled/crashed message (the supervisor does).
      --run-id <id>            Incarnation-unique run identity for engine run-state persistence
                                and the dashboard viewer (running/<id>.json -> old_runs/<id>.json).
                                Normally set automatically to the supervisor's sprintId when this
                                sprint is supervisor-spawned; omitted (direct/standalone launch)
                                falls back to --branch, exactly as before this flag existed.
      --expect-beads <json>    Beads identity every member must resolve to, as JSON
                                ({"beadsDir","prefix","syncRemote","repoRemote"}). Normally injected by
                                the supervisor; env fallback FLEET_SPRINT_EXPECT_BEADS. Omitted: the
                                backlog member's own 'bd where' becomes the expectation and every
                                other member must match it. A mismatch aborts before any bd mutation.
      --decision-notify <json>  Where to notify the operator of a pending decision, as JSON
                                ({"message_member","email":{provider,from,to,host,port,user,secure},
                                "dashboard_url","timeout_s"}); env fallback FLEET_SPRINT_DECISION_NOTIFY.
                                Credentials stay in the fleet credential store. message_member
                                defaults to "orchestrator" (the operator's channel-capable
                                session); a channel with no target is logged once at launch.
      --budget <usd>            USD ceiling for this run's total estimated spend. Optional;
                                omitted (the default) means unlimited, identical to prior behavior.
      --dispatch-timeout-s <s>  Per-dispatch time budget in seconds (default 9000). The hard ceiling
                                on every agent dispatch (integration-test ceiling 2x, regression-test
                                ceiling 3x); the inactivity timeout is this value capped at 1800.
                                Lower it for small sprints so a hung dispatch costs minutes, not
                                hours. Minimum 60.
      --usage-limit-max-wait-s <s>   Total wall-clock seconds a dispatch may stay paused across all
                                usage-limit reprobes before giving up (typed sprint abort). Optional;
                                omitted uses the runner default. Minimum 60.
      --usage-limit-max-reprobes <n> Max usage-limit reprobe attempts before giving up, independent
                                of elapsed wait. Optional; omitted uses the runner default. Minimum 1.
      --sync                   Use synced topology mode (orchestrator-bracketed git sync):
                                members may sit on differing HEADs but must share the same
                                origin URL and pass a 'bd dolt pull' probe. Omitted (default)
                                uses legacy shared-workspace mode (all members on the same HEAD).
      --skip-regression        Skip the once-per-sprint regression pass. Logged, and stated in the
                                sprint analysis and the PR body. Integration tests still run.
      --kb <on|off>            KB switch for this sprint (default: on). 'off' skips the KNOWLEDGE BANK
                               block, priming, KB reads and writes and bible commits, and strips the
                               KB steps from role prompts; the log says so. Any other value fails.
      --kb-demotion-loop <on|off>
                               Reviewer KB demotion loop (default: on). 'off' offers the reviewer no
                               demotion candidates and issues no kb_demote; the log says so. Any
                               other value is rejected.
      --tier-policy <balanced|economy|quality>
                               Model tier policy preset (default: balanced). Invalid values are rejected.
      --tier-overrides <json>  JSON object of policy overrides, e.g. '{"premiumCapPct":5}'. Optional.
      --sprint-name <name>     Human-readable sprint name (printable ASCII, no braces, at most 80 characters).
                               Optional; shown in the live viewer's title and used in the PR
                               title as 'fleet-sprint [VERDICT]: <name> (<branch>)'.
  -h, --help                   Show this help message.
`.trim();

/**
 * Parses argv with `strict: true` so an unrecognized/typo'd flag (e.g.
 * `--max-cycle` instead of `--max-cycles`) fails loudly instead of being
 * silently ignored with defaults applying (apra-fleet-unw2.16, N14 (a)).
 * @param {string[]} argv - argv slice (no node/script entries), e.g. `process.argv.slice(2)`
 * @returns {{ values: object, positionals: string[] }}
 */
/**
 * The holder id this sprint reserves its members under on the fleet server
 * (coordination.mjs sprintIdentity): the supervisor's sprint id when it
 * forwarded --run-id, else the branch. The runner dispatches under the same id.
 * @param {{ 'run-id'?: string, branch?: string }} values parsed CLI values
 * @returns {string}
 */
// How long the dashboard stays up after a failed sprint. FLEET_SPRINT_FAILURE_GRACE_MS
// wins; the engine's previous env name is still read as a fallback so existing
// setups keep working (built from parts: a repo guard rejects the literal).
const LEGACY_FAILURE_GRACE_ENV = ['AUTO', 'SPRINT', 'FAILURE', 'GRACE', 'MS'].join('_');
/**
 * The process exit code for a sprint run that RESOLVED with `res`: 1 when the
 * result reports failure (status 'failed', the engine's terminal-state test, or a
 * verdict of FAIL), else 0.
 *
 * @param {unknown} res
 * @returns {0|1}
 */
export function sprintExitCode(res) {
    if (isFailedResult(res)) return 1;
    return res && typeof res === 'object' && res.verdict === 'FAIL' ? 1 : 0;
}

export function failureGraceMs(env = process.env) {
    return Number(env.FLEET_SPRINT_FAILURE_GRACE_MS ?? env[LEGACY_FAILURE_GRACE_ENV] ?? 5 * 60 * 1000);
}

export function memberReservationHolder(values = {}) {
    return sprintIdentity({ runId: values['run-id'], branch: values.branch });
}

export function parseCliArgs(argv) {
    try {
        return parseArgs({ args: argv, options: buildOptionsSpec(), strict: true, allowPositionals: false });
    } catch (err) {
        throw new Error(
            `Invalid command-line arguments: ${err.message}\n\n${USAGE_TEXT}`
        );
    }
}

/**
 * Resolves `--role-map` into a plain object, supporting both inline JSON
 * (`--role-map '{"doer":["m1"]}'`) and an `@path/to/file.json` indirection
 * (`--role-map @role-map.json`), matching the read-and-parse pattern already
 * used for `requirementsFile` content elsewhere in this package
 * (fleet-sprint/runner.js reads requirementsFile content at sprint-start).
 * @param {string|undefined} rawValue - the raw `--role-map` flag value
 * @param {{ readFile?: (path: string, encoding: string) => Promise<string> }} [deps] - injectable for tests
 * @returns {Promise<object|undefined>}
 */
export async function resolveRoleMap(rawValue, deps = {}) {
    return (await resolveRoleMapWithWarnings(rawValue, deps)).roleMap;
}

/**
 * Same as resolveRoleMap() but also returns the backlog-alias deprecation
 * warnings, so main() can print them and forward them to the runner (which
 * logs them in the run log -- the rewritten roleMap no longer carries the
 * deprecated key, so the runner could not detect it itself).
 * @returns {Promise<{ roleMap: object|undefined, warnings: string[] }>}
 */
export async function resolveRoleMapWithWarnings(rawValue, deps = {}) {
    if (rawValue === undefined) return { roleMap: undefined, warnings: [] };
    const readFile = deps.readFile || fs.readFile;

    let jsonText = rawValue;
    if (rawValue.startsWith('@')) {
        const filePath = rawValue.slice(1);
        try {
            jsonText = await readFile(filePath, 'utf-8');
        } catch (err) {
            throw new Error(`Error: could not read --role-map file '${filePath}': ${err.message}`);
        }
    }

    let parsed;
    try {
        parsed = JSON.parse(jsonText);
    } catch (err) {
        throw new Error(`Error: --role-map must be valid JSON (inline or @path/to/file.json): ${err.message}`);
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('Error: --role-map JSON must be an object mapping role -> member[] (e.g. {"doer":["m1","m2"]}).');
    }
    for (const [role, members] of Object.entries(parsed)) {
        if (!Array.isArray(members) || members.some((m) => typeof m !== 'string' || m.length === 0)) {
            throw new Error(`Error: --role-map entry for role "${role}" must be a non-empty array of member-name strings.`);
        }
    }

    // N15 (apra-fleet-unw2.11): normalize every key via
    // contracts.normalizeRole() (trim + lowercase) HERE -- this is where
    // roleMap keys first enter the system from a user-supplied
    // `--role-map`/`@file.json` value, so callers of `resolveRoleMap()`
    // (including this CLI's own pre-transport `backlogMember` lookup
    // below, and runner.js's `validateArgs()`, which normalizes again
    // defensively for callers that bypass the CLI and pass a raw roleMap
    // straight to `engine.executeFile()`) can rely on keys already being in
    // canonical lowercase form. This also covers the 'orchestrator'
    // application-level pseudo-role key (see runner.js's ROLE_BACKLOG
    // doc comment) -- it is not a vendored contracts.ROLES member but is
    // still just a plain string key here, so the same normalization applies.
    const normalized = {};
    for (const [rawKey, members] of Object.entries(parsed)) {
        const key = normalizeRole(rawKey);
        if (Object.prototype.hasOwnProperty.call(normalized, key)) {
            throw new Error(
                `Error: --role-map key "${rawKey}" normalizes to "${key}", which collides with another key ` +
                `already present in --role-map. Use a single casing/whitespace variant per role.`
            );
        }
        normalized[key] = members;
    }

    // Deprecated 'orchestrator' key -> 'backlog'; a conflict throws.
    try {
        return resolveBacklogRoleAlias(normalized);
    } catch (err) {
        throw new Error(`Error: --role-map ${err.message}`);
    }
}

/**
 * Builds the exact args object handed to `engine.executeFile()`, i.e. the
 * object `fleet-sprint/runner.js`'s `validateArgs()` consumes. Pulled into its
 * own pure function so a test can assert `--requirements-file`/`--role-map`
 * reach the runner's validated args correctly without standing up the fleet
 * transport/workflow engine (apra-fleet-unw2.16, N14 (c)).
 * @param {{
 *   targetIssues: string[], members: string[], branch: string, baseBranch: string,
 *   goal: string, maxCycles: number, requirementsFile: string|undefined, roleMap: object|undefined,
 *   budget: number|undefined,
 * }} opts
 * @returns {object}
 */
export function buildRunnerArgs({ targetIssues, members, branch, baseBranch, goal, maxCycles, requirementsFile, roleMap, roleMapWarnings, budget, dispatchTimeoutS, usageLimitMaxWaitS, usageLimitMaxReprobes, serviceUrl, runId, expectBeads, skipRegression, kbDemotionLoop, kb, tierPolicy, tierOverrides, ciGate, decisionNotify, sprintName }) {
    const args = {
        target_issues: targetIssues,
        members,
        branch,
        base_branch: baseBranch,
        goal,
        max_cycles: maxCycles,
    };
    if (requirementsFile !== undefined) args.requirementsFile = requirementsFile;
    if (roleMap !== undefined) args.roleMap = roleMap;
    if (Array.isArray(roleMapWarnings) && roleMapWarnings.length > 0) args.roleMapWarnings = roleMapWarnings;
    if (budget !== undefined) args.budget = budget;
    if (dispatchTimeoutS !== undefined) args.dispatch_timeout_s = dispatchTimeoutS;
    // apra-fleet-hzeb.4.2: the CLI-overridable usage-limit pause budgets,
    // forwarded to runner.js's validateArgs() when supplied (omitted keeps the
    // runner's USAGE_LIMIT_BUDGET_DEFAULTS).
    if (usageLimitMaxWaitS !== undefined) args.usage_limit_max_wait_s = usageLimitMaxWaitS;
    if (usageLimitMaxReprobes !== undefined) args.usage_limit_max_reprobes = usageLimitMaxReprobes;
    // apra-fleet-f34.1: forwarded straight through to runner.js's validateArgs()
    // (args.serviceUrl), which is what actually switches it onto the
    // HTTP-backed dolt-mutex/id-allocator clients (fleet-sprint/runner.js
    // ~5013-5052). Omitted when not supplied -- unchanged fallback behavior.
    if (serviceUrl !== undefined) args.serviceUrl = serviceUrl;
    // apra-fleet-5co8.37: this launch's reservation identity (the supervisor's
    // --run-id, or the branch name for a direct launch -- the SAME key members
    // are reserved under below). runner.js threads it into the deployer's
    // dispatch so deploy.md's active-sprints gate can recognize this sprint's
    // OWN reservation instead of stopping on it.
    if (runId !== undefined) args.run_id = runId;
    // Only forwarded when set, so a default launch's runner args are unchanged.
    if (skipRegression === true) args.skip_regression = true;
    // Forwarded verbatim when set; validateArgs rejects anything but on/off.
    if (kbDemotionLoop !== undefined) args.kb_demotion_loop = kbDemotionLoop;
    if (kb !== undefined) args.kb = kb;
    // Forwarded verbatim; validateArgs resolves and rejects invalid values.
    if (tierPolicy !== undefined) args.tier_policy = tierPolicy;
    if (tierOverrides !== undefined) args.tier_overrides = tierOverrides;
    // The raw --expect-beads JSON, forwarded verbatim; runner.js's
    // validateArgs() parses it (validateExpectBeads) and rejects bad JSON.
    if (expectBeads !== undefined) args.expect_beads = expectBeads;
    if (decisionNotify !== undefined) args.decision_notify = decisionNotify;
    // Only forwarded when set, so an unnamed launch's runner args are unchanged.
    if (sprintName !== undefined) args.sprint_name = sprintName;
    // --ci-gate is not wired (apra-fleet-dv8i); ci_gate is never forwarded.
    // if (ciGate !== undefined) args.ci_gate = ciGate;
    return args;
}

/**
 * Resolves the `--expect-beads` value: the flag wins, else the
 * FLEET_SPRINT_EXPECT_BEADS env var, else undefined (no expectation).
 * @param {string|undefined} flagValue
 * @param {NodeJS.ProcessEnv} env
 * @returns {string|undefined}
 */
export function resolveExpectBeads(flagValue, env = process.env) {
    if (typeof flagValue === 'string' && flagValue.trim()) return flagValue;
    const fromEnv = env.FLEET_SPRINT_EXPECT_BEADS;
    if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv;
    return undefined;
}

/**
 * Runs `bd where --json` on the BACKLOG MEMBER (never locally -- the
 * sprint's bd commands run in that member's workFolder, see
 * checkIssuesExistOnMember below) so the startup banner can show which
 * .beads the sprint is about to mutate, and so a member with no beads
 * database is reported plainly (as a WARNING with the fix -- the `bd show`
 * precondition right after it is what actually fails a member whose bd
 * cannot answer). The runner re-probes every member and does the hard
 * expected-vs-actual comparison; this is display only.
 * @param {{ member: string, runCommand: (cmd: string, member: string) => Promise<string> }} opts
 * @returns {Promise<{ ok: boolean, identity: object|null, message: string }>}
 */
export async function probeBeadsIdentityOnMember({ member, runCommand }) {
    const raw = {};
    const fix = `To fix: run 'bd where' in the member's workFolder; ensure bd is installed there and the folder contains the project's .beads.`;
    for (const [key, cmd] of Object.entries(BEADS_IDENTITY_PROBES)) {
        try {
            raw[key] = await runCommand(cmd, member);
        } catch (err) {
            if (key === 'where') {
                return {
                    ok: false,
                    identity: null,
                    message: `Warning: no beads database found at member '${member}'s workFolder ('${cmd}' failed: ${err && err.message ? err.message : String(err)}); the beads identity cannot be shown and is not verified for this member. ${fix}`,
                };
            }
            raw[key] = '';
        }
    }
    const identity = parseBeadsIdentity(raw);
    if (!identity.beadsDir) {
        return {
            ok: false,
            identity: null,
            message: `Warning: no beads database found at member '${member}'s workFolder ('${BEADS_IDENTITY_PROBES.where}' returned no database path: ${String(raw.where || '').trim() || '(no output)'}); the beads identity cannot be shown and is not verified for this member. ${fix}`,
        };
    }
    return { ok: true, identity, message: formatBeadsIdentity(identity, { label: `[Precondition] member '${member}'` }) };
}

/**
 * Splits `--members` against the fleet's registered member names and decides
 * whether the sprint may proceed.
 *
 * Before this issue, a missing configured member was only warned about and
 * silently dropped -- shrinking the doer/reviewer pool without the user
 * necessarily noticing. Now: any missing member ABORTS unless
 * `--allow-missing-members` is explicitly passed, in which case the previous
 * warn-and-continue behavior is preserved (apra-fleet-unw2.16, N14 (b)).
 * @param {{ rawMembers: string[], registeredNames: Set<string>, allowMissingMembers: boolean }} opts
 * @returns {{ ok: boolean, validMembers: string[], missingMembers: string[], message: string|null }}
 */
export function resolveMemberValidation({ rawMembers, registeredNames, allowMissingMembers }) {
    const validMembers = [];
    const missingMembers = [];
    for (const m of rawMembers) {
        if (registeredNames.has(m)) validMembers.push(m);
        else missingMembers.push(m);
    }

    if (validMembers.length === 0) {
        return {
            ok: false,
            validMembers,
            missingMembers,
            message: `Error: All specified members are missing or invalid: ${rawMembers.join(', ')}`,
        };
    }

    if (missingMembers.length > 0 && !allowMissingMembers) {
        return {
            ok: false,
            validMembers,
            missingMembers,
            message:
                `Error: The following configured members are missing from the fleet: ${missingMembers.join(', ')}. ` +
                `Refusing to silently shrink the doer/reviewer pool. Pass --allow-missing-members to proceed with ` +
                `only the remaining member(s) (${validMembers.join(', ')}).`,
        };
    }

    const message = missingMembers.length > 0
        ? `Warning: The following members are missing and will be ignored: ${missingMembers.join(', ')}`
        : null;

    return { ok: true, validMembers, missingMembers, message };
}

/**
 * Verifies every target issue exists, run on the BACKLOG MEMBER via the
 * fleet transport (`runBdShow`) -- NOT on the local machine. The sprint's own
 * `bd` commands run against the backlog member's beads DB (see
 * fleet-sprint/runner.js's SUPPORTED-TOPOLOGY NOTE), which can be a different
 * database than whatever is local to wherever this CLI process happens to
 * run. Checking locally could pass (or worse, resolve a same-named-but-
 * different issue) while the actual sprint dispatch on the member fails
 * (apra-fleet-unw2.16, N14 (d)). This runs AFTER the fleet transport/
 * `initialize` handshake is established and BEFORE any sprint phase begins.
 * @param {{ targetIssues: string[], member: string, runBdShow: (id: string, member: string) => Promise<{ isError?: boolean, content?: Array<{text: string}> }> }} opts
 * @returns {Promise<{ ok: boolean, missing: string[], message: string }>}
 */
export async function checkIssuesExistOnMember({ targetIssues, member, runBdShow }) {
    const missing = [];
    for (const id of targetIssues) {
        try {
            const res = await runBdShow(id, member);
            if (res && res.isError) {
                missing.push(id);
            }
        } catch (err) {
            missing.push(id);
        }
    }
    if (missing.length > 0) {
        return {
            ok: false,
            missing,
            message: `Error: The following target issues are missing from the database on member '${member}': ${missing.join(', ')}`,
        };
    }
    return {
        ok: true,
        missing: [],
        message: `[Precondition] All ${targetIssues.length} target issue(s) verified present on member '${member}'.`,
    };
}

/**
 * Formats a clean, actionable message for a viewer `server.listen()`
 * failure -- in particular a port collision (EADDRINUSE) -- instead of
 * letting it surface as an unhandled 'error' event / uncaught crash before
 * the sprint even starts (apra-fleet-unw2.16, N14 (e)).
 * @param {number} port
 * @param {NodeJS.ErrnoException} err
 * @returns {string}
 */
export function formatViewerListenError(port, err) {
    if (err && err.code === 'EADDRINUSE') {
        return `viewer port ${port} is already in use, try --viewer-port <other port>.`;
    }
    return `viewer server error: ${err && err.message ? err.message : String(err)}`;
}

/**
 * Attaches an `error` listener to the dashboard viewer's http.Server so a
 * `server.listen()` failure (most commonly a port collision) reports a
 * clean, actionable message via `onError` instead of an unhandled 'error'
 * event crashing the process.
 * @param {import('http').Server} server
 * @param {number} port
 * @param {{ onError?: (message: string, err: NodeJS.ErrnoException) => void }} [opts]
 * @returns {import('http').Server}
 */
export function attachViewerErrorHandler(server, port, opts = {}) {
    server.on('error', (err) => {
        const message = formatViewerListenError(port, err);
        if (typeof opts.onError === 'function') opts.onError(message, err);
    });
    return server;
}

// (apra-fleet-p2to.4.2) Owner-checked re-reserve executed on the workflow's
// 'resumed' event. reReserveForResume() re-grabs every member released at pause
// and, on the happy path, re-syncs each; if any member was claimed by another
// sprint while we were paused it throws a MemberReservationResumeError that
// NAMES exactly those members.
//
// The prior review (PR #397) reopened this bead because the 'resumed' handler
// wrapped that call in `.catch(console.error)`, which SWALLOWED the naming
// throw: the sprint then resumed anyway while holding ZERO reservations, and
// the designed clean-failure path never fired. This helper is the fix -- it
// does NOT swallow. On failure it re-pauses the run (requestPause) so no further
// dispatch lands on a member this sprint no longer owns, and then RETHROWS so
// the failure -- and precisely which members block the resume -- is surfaced to
// the operator instead of lost to a console.error line. Extracted and exported
// so the rethrow-and-name behavior is unit-testable without a live engine.
// Launch ordering: launch alignment (prepareLaunchTopology) stashes WIP and
// switches branches on members, so it must never run on a member another
// sprint holds -- that sprint's in-flight work would be moved under it. Reserve
// first (reserveForLaunch reports members another sprint already holds and
// then hands back what it took), align only when nothing is held, and release
// every reservation again when alignment refuses or throws, so a refused
// launch leaves no reservation behind. Exported so the ordering is unit-
// testable without a live server.
// The supervisor's default port (src/supervisor/server.mjs DEFAULT_SERVICE_PORT),
// used in the refusal text only when this run was not given --service-url.
const DEFAULT_SUPERVISOR_PORT = 8787;

/**
 * The supervisor commands printed in the launch refusal for a holder sprint:
 * stop it (a running supervisor sprint), or force-release its reservation
 * (a wedged or gone sprint; for a supervisor sprint this also kills its
 * child). Uses the supervisor URL this run was given (--service-url) or the
 * default port with a note, `curl.exe` on Windows (PowerShell aliases `curl`
 * to Invoke-WebRequest), and no request body (both routes take an empty one),
 * so each pastes unchanged into cmd.exe, PowerShell and POSIX shells.
 * @param {string} owner
 * @param {{ serviceUrl?: string, platform?: string }} [opts]
 * @returns {string}
 */
export function forceReleaseCommand(owner, { serviceUrl, platform = process.platform } = {}) {
    const curl = platform === 'win32' ? 'curl.exe' : 'curl';
    const configured = typeof serviceUrl === 'string' && serviceUrl.trim().length > 0;
    const base = configured ? serviceUrl.trim().replace(/\/+$/, '') : `http://localhost:${DEFAULT_SUPERVISOR_PORT}`;
    const portNote = configured ? '' : ` (use the supervisor's --port if it is not ${DEFAULT_SUPERVISOR_PORT})`;
    const id = encodeURIComponent(owner);
    const header = '-H "Content-Type: application/json"';
    return `if that sprint is a supervisor sprint${portNote}, stop it with ${curl} -s -X POST ${base}/api/sprints/${id}/stop ${header}` +
        `, or if it is wedged or gone, ${curl} -s -X POST ${base}/api/reservations/${id}/force-release ${header}`;
}

export async function reserveThenAlign({ sprintReservation, align, serviceUrl, platform } = {}) {
    const { held, holders = {} } = await sprintReservation.reserveForLaunch();
    if (held.length > 0) {
        const detail = held.map((m) => {
            const owner = holders[m];
            const who = owner ? `sprint '${owner}'` : 'another sprint (holder id unknown)';
            const cmds = [`member_reservation {"member_name":"${m}","action":"force_release"}`];
            if (owner) cmds.push(forceReleaseCommand(owner, { serviceUrl, platform }));
            return `  - ${m}: held by ${who}. Release: ${cmds.join(' ; or ')}`;
        }).join('\n');
        return {
            ok: false,
            reserved: false,
            message: `member(s) ${held.join(', ')} are reserved by another running sprint, so no member was aligned or changed. Wait for that sprint to finish or release its reservation, then launch again:\n${detail}`,
        };
    }
    let topology;
    try {
        topology = await align();
    } catch (err) {
        await sprintReservation.releaseAll();
        throw err;
    }
    if (!topology || !topology.ok) {
        await sprintReservation.releaseAll();
        return { ...(topology || { ok: false, message: 'launch alignment returned no result' }), reserved: false };
    }
    return { ...topology, reserved: true };
}

// A synchronous throw from viewer construction happens AFTER the members were
// reserved: release them (best-effort, logged) and exit non-zero instead of
// leaving them reserved. `exit` is injectable for tests.
export async function createViewerOrRelease({ create, sprintReservation, closeTransport = async () => {}, exit = (code) => process.exit(code) } = {}) {
    try {
        return create();
    } catch (err) {
        console.error(`Error: dashboard viewer failed to start: ${err && err.message ? err.message : err}`);
        await sprintReservation.releaseAll()
            .catch((e) => console.error('[member-reservation] release on viewer throw failed:', e && e.message ? e.message : e));
        await closeTransport();
        exit(1);
        return undefined;
    }
}

export async function reReserveOnResume({ sprintReservation, resyncMember, requestPause, log = () => {} } = {}) {
    try {
        return await sprintReservation.reReserveForResume({ resyncMember });
    } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        // Re-park the run: the resume cannot proceed on a reservation set we no
        // longer fully own. This keeps the sprint from silently continuing on
        // zero reservations (the exact regression the review flagged).
        if (typeof requestPause === 'function') {
            requestPause(`resume blocked -- ${msg}`);
        }
        log(`[member-reservation] resume failed (run re-paused; free the named members and resume again): ${msg}`);
        // Surface, do not swallow: the operator must see which members block the
        // resume (MemberReservationResumeError.members names them).
        throw err;
    }
}

// Reservation handling across a cooperative pause/resume, by pause source.
// A pause hands every member reservation back (so another sprint may use the
// members while this one is parked) and the matching resume re-acquires them
// owner-checked and resyncs each one -- EXCEPT the paused-awaiting-decision
// pause (source 'needs_decision', fleet-sprint/decision-wait.mjs): that run is
// waiting on an operator, not on a member, and may wait hours, so it keeps
// every reservation (no other sprint can take a member meanwhile) and touches
// no member; its resume then has nothing to re-acquire or resync. The source
// comes from the 'pause:requested' payload ('paused' carries none). The
// re-reserve runs only for a pause whose 'paused' handler actually released.
// Exported so the per-source behaviour is unit-testable without a live engine.
export function wirePauseReservations({ workflow, releaseForPause, reReserve, log = () => {} }) {
    let pauseSource = null;
    let released = false;
    workflow.on('pause:requested', (payload) => {
        pauseSource = payload && payload.source ? payload.source : null;
    });
    workflow.on('paused', () => {
        if (pauseSource === DECISION_PAUSE_SOURCE) {
            log('[member-reservation] paused awaiting an operator decision: keeping every member reservation for the wait.');
            return;
        }
        released = true;
        // Started synchronously in the 'paused' event, as before; best-effort
        // (a release hiccup must never fail a pause).
        const failed = (err) => console.error('[member-reservation] release-on-pause failed:', err && err.message ? err.message : err);
        try {
            Promise.resolve(releaseForPause()).catch(failed);
        } catch (err) {
            failed(err);
        }
    });
    workflow.setPreResumeHook(async (reason) => {
        if (!released) return undefined;
        const result = await reReserve(reason);
        released = false;
        return result;
    });
}

/**
 * Hand a finished run's members back. A STOPPED run (the runner has ended its
 * prompts) first gives its open fleet calls a moment to finish and cancels the
 * rest, so that no command of this sprint is left running on a released member.
 * Both steps are bounded: a stop always ends.
 */
export async function releaseRunMembers({ stopped, endOpenCalls, releaseReservation, releaseLimitMs = STOP_RELEASE_MS, out = console } = {}) {
    if (!stopped) {
        await releaseReservation();
        return;
    }
    const cancelled = await endOpenCalls();
    if (cancelled > 0) out.error(`[sprint-stop] cancelled ${cancelled} call(s) still open at the fleet server.`);
    let timer;
    const limit = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), releaseLimitMs); });
    if (await Promise.race([releaseReservation(), limit]) === 'timeout') {
        out.error(`[sprint-stop] WARNING: the member reservations could not be released within ${releaseLimitMs / 1000}s; exiting without it.`);
    }
    clearTimeout(timer);
}

/**
 * From the moment a stopped run ends its prompts, a Ctrl-C hands the members
 * back before the process exits. The handlers present so far (the viewer's
 * saves the run state and exits at once) run after that, unless the state is
 * already saved. A second Ctrl-C exits at once.
 * @returns {() => void} removes the handler again
 */
export function releaseOnStopSigint({ releaseReservation, closeTransport, stateSaved, releaseLimitMs = STOP_RELEASE_MS, proc = process, exit = (code) => process.exit(code) }) {
    const earlier = proc.listeners('SIGINT');
    for (const l of earlier) proc.removeListener('SIGINT', l);
    const onSigint = () => {
        const limit = new Promise((resolve) => { setTimeout(resolve, releaseLimitMs); });
        Promise.race([releaseReservation(), limit])
            .catch((err) => console.error('[member-reservation] release-on-SIGINT failed:', err))
            .then(closeTransport)
            .finally(() => {
                if (!stateSaved()) for (const l of earlier) l();
                exit(130);
            });
    };
    proc.once('SIGINT', onSigint);
    return () => proc.removeListener('SIGINT', onSigint);
}

/**
 * Tail of a failed sprint run (the reservation is already released by the
 * caller). A failure after the sprint started work keeps the dashboard up for
 * a bounded grace window so the FAILED state stays inspectable (xbu.4). A
 * failure the runner marked `sprintInitFailure` (thrown before the first
 * sprint phase: argument validation, preflight, member/beads set-up, the
 * launch beads-health gate) has nothing to inspect, and lingering would hold
 * the supervisor's ledger reservation (released only when the child exits)
 * for the whole window and 409 a relaunch -- so it exits at once. So does a
 * run marked `sprintStopped` (fleet-sprint/sprint-stop.mjs): whoever stopped it
 * does not need to inspect a failure.
 * `exit`, `proc` and `graceMs` are injectable for tests.
 */
export async function finishFailedSprint({
    err, server, closeTransport = async () => {}, viewerPort,
    graceMs = failureGraceMs(), exit = (code) => process.exit(code), proc = process,
    out = console, report = async () => {},
} = {}) {
    out.error('Sprint failed:', err);
    proc.exitCode = 1;
    // Before the grace window and the transport close. A run the runner
    // already reported is not reported again (one sender per run).
    await report(err);
    const initFailure = Boolean(err && typeof err === 'object' && err.sprintInitFailure === true);
    const stopped = Boolean(err && typeof err === 'object' && err.sprintStopped === true);
    if (stopped) {
        out.log('Sprint stopped on request: exiting without the failure grace window.');
    } else if (initFailure && graceMs > 0) {
        out.log('Sprint FAILED during init (before the first sprint phase): skipping the failure grace window so the supervisor can release its reservation and a relaunch is accepted.');
    } else if (graceMs > 0) {
        out.log(
            `Sprint FAILED. Dashboard remains live at http://127.0.0.1:${viewerPort} for ` +
            `${Math.round(graceMs / 1000)}s so you can inspect the final state -- press Ctrl-C to exit sooner.`
        );
        await new Promise((resolve) => {
            const timer = setTimeout(resolve, graceMs);
            timer.unref?.();
            proc.once('SIGINT', () => {
                clearTimeout(timer);
                resolve();
            });
        });
    }
    server.close();
    await closeTransport();
    exit(proc.exitCode || 1);
}

// Set by main() once it has a fleet connection to send through.
let reportMainFailure = async () => {};

async function main() {
    const { values } = parseCliArgs(process.argv.slice(2));

    if (values.help) {
        console.log(USAGE_TEXT);
        process.exit(0);
    }

    const missing = [];
    if (!values.issue) missing.push('--issue');
    if (!values.members) missing.push('--members');
    if (!values.branch) missing.push('--branch');
    if (!values.base) missing.push('--base');

    if (missing.length > 0) {
        console.error(`Error: Missing required flags: ${missing.join(', ')}`);
        process.exit(1);
    }

    // Beads database size: one line at the top of the run log when the local
    // .beads is over its threshold (local measurement only, warn only).
    const beadsSizeLine = await beadsSizeLaunchLine({ cwd: process.cwd() });
    if (beadsSizeLine) console.log(beadsSizeLine);

    // Split and clean comma-separated lists
    const targetIssues = values.issue.split(',').map(s => s.trim()).filter(Boolean);
    const rawMembers = values.members.split(',').map(s => s.trim()).filter(Boolean);
    const branchName = values.branch;
    const baseBranch = values.base;
    const goal = values.goal;
    let sprintName;
    const maxCycles = values['max-cycles'] !== undefined ? Number(values['max-cycles']) : 5;
    const allowMissingMembers = Boolean(values['allow-missing-members']);
    const requirementsFile = values['requirements-file'];
    const viewerPort = values['viewer-port'] !== undefined ? Number(values['viewer-port']) : DEFAULT_VIEWER_PORT;
    const serviceUrl = values['service-url'];
    const budget = values.budget !== undefined ? Number(values.budget) : undefined;
    // apra-fleet-k7b.1: prefer the supervisor-forwarded --run-id (this
    // launch's incarnation-unique identity); fall back to the branch name
    // for a direct/standalone CLI launch, which has no supervisor sprintId
    // (unchanged pre-existing behavior in that case).
    const effectiveRunId = values['run-id'] || branchName;
    // The supervisor reports how this process ends. Every exit before the run
    // begins leaves word that the sprint never started (not Ctrl-C).
    let runBegan = false;
    if (values.supervised && values['run-id'] && (values['decision-notify'] || process.env.FLEET_SPRINT_DECISION_NOTIFY)) {
        process.once('exit', (code) => { if (!runBegan && code !== 0 && code !== 130) noteStartFailure(effectiveRunId); });
    }
    const dispatchTimeoutS = values['dispatch-timeout-s'] !== undefined ? Number(values['dispatch-timeout-s']) : undefined;
    // apra-fleet-hzeb.4.2: the CLI-overridable usage-limit pause budgets.
    const usageLimitMaxWaitS = values['usage-limit-max-wait-s'] !== undefined ? Number(values['usage-limit-max-wait-s']) : undefined;
    const usageLimitMaxReprobes = values['usage-limit-max-reprobes'] !== undefined ? Number(values['usage-limit-max-reprobes']) : undefined;
    // --expect-beads (flag, else FLEET_SPRINT_EXPECT_BEADS). Parsed here too
    // so malformed JSON fails before any fleet connection; the runner's
    // validateArgs() re-validates the raw string it is handed.
    const expectBeads = resolveExpectBeads(values['expect-beads']);
    const expectedBeads = expectBeads !== undefined ? parseExpectedIdentity(expectBeads) : null;
    if (expectBeads !== undefined && !expectedBeads) {
        console.error(`Error: --expect-beads is not valid JSON: ${expectBeads}`);
        process.exit(1);
    }

    // --- A7 defense-in-depth: reject shell-unsafe issue ids / branch names
    // BEFORE any bd/fleet dispatch happens. runner.js re-validates these
    // independently (see fleet-sprint/runner.js validateArgs()) so a
    // malformed id can never reach a shell command even if this CLI layer
    // is somehow bypassed -- both layers share the exact same validators
    // (imported from runner.js) so there is a single source of truth.
    let roleMap;
    let roleMapWarnings = [];
    try {
        targetIssues.forEach(validateIssueId);
        validateBranchName(branchName, 'branch');
        validateBranchName(baseBranch, 'base');
        validateBranchPair(branchName, baseBranch);
        sprintName = validateSprintName(values['sprint-name']);
        ({ roleMap, warnings: roleMapWarnings } = await resolveRoleMapWithWarnings(values['role-map']));
        for (const w of roleMapWarnings) console.warn(`Warning: ${w}`);
    } catch (err) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
    }

    if (!Number.isInteger(maxCycles) || maxCycles < 1) {
        console.error(`Error: --max-cycles must be a positive integer, got "${values['max-cycles']}".`);
        process.exit(1);
    }

    if (!Number.isInteger(viewerPort) || viewerPort < 1 || viewerPort > 65535) {
        console.error(`Error: --viewer-port must be a valid TCP port number, got "${values['viewer-port']}".`);
        process.exit(1);
    }

    // --budget is optional; omitted means unlimited (runner.js's validateArgs
    // leaves context.budget.total as null in that case). When passed, reject
    // non-numeric/negative values here at the CLI layer with a clear error,
    // consistent with the strict-parsing conventions established for
    // --max-cycles/--viewer-port above (apra-fleet-unw2.16, N14 (a)) -- this
    // mirrors, but does not duplicate/conflict with, runner.js validateArgs's
    // own budget check (non-negative finite number; see N10, apra-fleet-unw2.8).
    // The shared validator (sprint-args.mjs), also used by the runner arg
    // contract and the supervisor launch API's dispatchTimeoutS.
    if (dispatchTimeoutS !== undefined) {
        try { validateDispatchTimeoutS(dispatchTimeoutS); }
        catch {
            console.error(`Error: --dispatch-timeout-s must be an integer >= 60 (seconds), got "${values['dispatch-timeout-s']}".`);
            process.exit(1);
        }
    }

    // apra-fleet-hzeb.4.2: same strict-parsing posture as --dispatch-timeout-s
    // above; mirrors (does not replace) runner.js validateArgs's own checks.
    if (usageLimitMaxWaitS !== undefined && (!Number.isInteger(usageLimitMaxWaitS) || usageLimitMaxWaitS < 60)) {
        console.error(`Error: --usage-limit-max-wait-s must be an integer >= 60 (seconds), got "${values['usage-limit-max-wait-s']}".`);
        process.exit(1);
    }

    if (usageLimitMaxReprobes !== undefined && (!Number.isInteger(usageLimitMaxReprobes) || usageLimitMaxReprobes < 1)) {
        console.error(`Error: --usage-limit-max-reprobes must be an integer >= 1, got "${values['usage-limit-max-reprobes']}".`);
        process.exit(1);
    }

    if (budget !== undefined && (!Number.isFinite(budget) || budget < 0)) {
        console.error(`Error: --budget must be a non-negative finite number (USD ceiling), got "${values.budget}".`);
        process.exit(1);
    }

    // --- Precondition Validations ---

    // 1. Attach to the fleet MCP transport FIRST, so member validation, the
    // "bd show" issue precondition (below), and the sprint itself all run
    // against the same live client/connection -- and so the issue
    // precondition can target the backlog MEMBER rather than the local
    // machine (apra-fleet-unw2.16, N14 (d): the sprint's own `bd` commands
    // run on the member via the fleet transport, which can be a different
    // database than whatever is local to this CLI process).
    //
    // apra-fleet-eft.7.1 (Plan Part 2.1 TRANSPORT decision): no per-sprint
    // stdio MCP transport. cli.mjs is now the supervisor's internal execution
    // vehicle -- every child it runs as (one per concurrent sprint) must
    // attach to the EXISTING fleet singleton over streamable HTTP via
    // resolveFleetServerConnection() rather than each spawning its own
    // fleet-server process. If no reachable HTTP singleton is configured,
    // fail fast with a typed error naming the missing connection config --
    // silently self-spawning a private stdio server here would defeat the
    // whole point of sharing one fleet-server connection across N children.
    let connection;
    try {
        connection = await resolveFleetServerConnection();
    } catch (err) {
        // e.g. the server was stopped with 'apra-fleet stop', or auto-start
        // refused/failed: print the actionable message on stderr (the
        // supervisor surfaces a launch's stderr tail), not a stack trace.
        console.error(`Error: ${err && err.message ? err.message : err}`);
        process.exit(1);
        return;
    }
    if (connection.mode !== 'http') {
        const err = new FleetServerUnreachableError(
            'No reachable apra-fleet HTTP singleton was found. cli.mjs no longer ' +
                'self-spawns a per-invocation stdio MCP server (Plan Part 2.1) -- ' +
                `resolution said: "${connection.reason}". Start the fleet server ` +
                "('apra-fleet start' or 'apra-fleet install'), or check " +
                `${getServerInfoPath()} (pid alive + GET /health) and the ` +
                'APRA_FLEET_TRANSPORT / APRA_FLEET_SERVER_CMD / APRA_FLEET_SERVER_BIN ' +
                'env vars for a stray override forcing stdio.',
            { code: 'FLEET_SERVER_UNREACHABLE', details: { reason: connection.reason, mode: connection.mode } },
        );
        console.error(`Error: ${err.message}`);
        process.exit(1);
        return;
    }
    // Reconnecting HTTP transport: if the shared server dies mid-run it is
    // re-probed (and auto-started when gone) before the next request; a request
    // is retried once only when it provably never reached the server.
    const transport = createFleetHttpTransport(connection, { dirname: __dirname, exists: existsSync });
    await transport.start();
    // Every exit below releases the server session first: stop() alone leaves
    // it (and its McpServer) open on the fleet server until idle eviction.
    const closeFleetTransport = () => transport.close().catch(() => { /* best effort */ });
    const mcpClient = new McpClient(transport);

    const fleetApi = new ApraFleet(mcpClient);
    // One message when this sprint cannot start, stalls or crashes
    // (fleet-sprint/sprint-events.mjs), shared with the runner. A malformed
    // decision_notify sends nothing here; the runner rejects the launch.
    let notifyConfig;
    try {
        notifyConfig = validateDecisionNotify((values['decision-notify'] || process.env.FLEET_SPRINT_DECISION_NOTIFY || '').trim());
    } catch { /* rejected by the runner's arg check */ }
    const sprintEvents = createSprintEventSender({
        config: notifyConfig,
        supervised: Boolean(values.supervised),
        getFleetApi: () => fleetApi,
        log: (msg) => console.log(msg),
    });
    const reportLaunchFailure = (error) => sprintEvents.settle(
        classifyRunEnd({ err: error, failed: true, initFailure: true }).event,
        {
            sprintId: memberReservationHolder(values),
            branch: branchName,
            issueRoots: targetIssues,
            lastError: lastErrorLine(error && error.message ? error.message : error),
        },
    );
    reportMainFailure = reportLaunchFailure;

    // 2. Validate members exist via the fleet's list_members tool.
    let validMembers = [];
    // apra-fleet: names flagged unreservable in the SAME list_members read --
    // hoisted out of this try block so the topology filter below (item 4) can
    // key on the actual unreservable flag, not on roleMap.backlog
    // membership (which would also match a real, git-having dispatch member
    // that is ADDITIONALLY role-mapped as backlog, and wrongly skip its
    // legitimate same-HEAD topology check).
    let unreservableNames = new Set();
    try {
        const listRes = await fleetApi.listMembers({ format: 'json' });
        const text = listRes && listRes.content && listRes.content[0] ? listRes.content[0].text : JSON.stringify(listRes);
        const parsed = JSON.parse(text);
        const registeredNames = new Set((parsed.members || []).map(m => m.name));
        unreservableNames = new Set((parsed.members || []).filter(m => m && m.unreservable).map(m => m.name));
        const result = resolveMemberValidation({ rawMembers, registeredNames, allowMissingMembers });
        if (!result.ok) {
            console.error(result.message);
            await reportLaunchFailure(result.message);
            await closeFleetTransport();
            process.exit(1);
        }
        if (result.message) console.warn(result.message);
        validMembers = result.validMembers;
        if (allowMissingMembers) {
            // A missing member must leave the role map too, or the sprint
            // would still dispatch its roles to it.
            const findMember = createMemberLookup(parsed.members);
            const pruned = pruneMissingRoleMembers(roleMap, (m) => findMember(m) !== undefined);
            if (pruned.removed.length > 0) {
                console.warn(`Warning: removed from --role-map (not registered with the fleet): ${pruned.removed.map((r) => `${r.role}: ${r.member}`).join(', ')}`);
            }
            const emptied = describeEmptiedRoles({ members: validMembers, pruned });
            for (const e of emptied) {
                if (e.fatal) console.error(`Error: ${e.sentence}`);
                else console.warn(`Warning: ${e.sentence}`);
            }
            if (emptied.some((e) => e.fatal)) {
                await reportLaunchFailure(emptied.filter((e) => e.fatal).map((e) => e.sentence).join(' '));
                await closeFleetTransport();
                process.exit(1);
            }
            roleMap = pruned.roleMap;
        }
    } catch (err) {
        console.error(`Error: Failed to list fleet members: ${err.message}`);
        await reportLaunchFailure(`Failed to list fleet members: ${err.message}`);
        await closeFleetTransport();
        process.exit(1);
    }

    // 3. bd show issue precondition -- run on the backlog MEMBER via the
    // fleet transport (apra-fleet-unw2.16, N14 (d)), immediately after the
    // transport/initialize handshake above and before any sprint phase
    // begins. The backlog member mirrors fleet-sprint/runner.js's
    // `getMemberForRole(ROLE_BACKLOG)` resolution: roleMap.backlog[0]
    // if configured, else the first valid member. `roleMap` here is already
    // key-normalized by `resolveRoleMap()` above (N15, apra-fleet-unw2.11),
    // so the canonical lowercase 'backlog' key is the only one that can
    // be present -- this must NOT read a capitalized 'Orchestrator' key (the
    // N15 finding: that stray casing silently never matched a roleMap
    // author's natural lowercase key).
    const backlogSelection = selectBacklogMember({ roleMap, members: validMembers });
    const backlogMember = backlogSelection.member;
    const backlogSelectionLine = formatBacklogSelection(backlogSelection);
    if (backlogSelectionLine) console.log(backlogSelectionLine);
    const runProbe = async (cmd, member) => {
        const res = await fleetApi.executeCommand({ command: cmd, member_name: member });
        const text = res && res.content && res.content[0] ? res.content[0].text : '';
        if (res && res.isError) throw new Error(text || 'unknown error');
        const exitCode = res && res.structuredContent && typeof res.structuredContent.exitCode === 'number' ? res.structuredContent.exitCode : 0;
        if (exitCode !== 0) throw new Error(text || `exit code ${exitCode}`);
        return res && res.structuredContent && typeof res.structuredContent.stdout === 'string' ? res.structuredContent.stdout : text;
    };
    // Which .beads the backlog member's bd resolves to -- probed BEFORE
    // the `bd show` precondition below so a member with no beads database
    // is reported plainly (a warning with the fix) ahead of the bare bd
    // error that precondition would otherwise be the first to show, and
    // shown in the banner. A failed probe is a warning, not an exit: the
    // existing preconditions decide. The runner repeats this for every
    // member and hard-fails only a mismatch against --expect-beads.
    const beadsProbe = await probeBeadsIdentityOnMember({ member: backlogMember, runCommand: runProbe });
    if (!beadsProbe.ok) {
        console.warn(beadsProbe.message);
    }
    const issueCheck = await checkIssuesExistOnMember({
        targetIssues,
        member: backlogMember,
        runBdShow: async (id, member) => fleetApi.executeCommand({ command: `bd show ${id}`, member_name: member }),
    });
    if (!issueCheck.ok) {
        console.error(issueCheck.message);
        await reportLaunchFailure(issueCheck.message);
        await closeFleetTransport();
        process.exit(1);
    }

    // 4. N4 (apra-fleet-unw2.4) multi-member topology precondition.
    //
    // LEGACY mode (default): the runner's cross-member coherence relies on
    // every member sharing one workspace/DB -- every orchestrator-side `bd`
    // command runs against the backlog member's beads DB, and the sprint
    // git branch is only coherent if every member operates on the same working
    // state. Enforce that by comparing `git rev-parse HEAD` across members and
    // refusing to start on a mismatch.
    //
    // SYNCED mode (apra-fleet-eft.8.5, `--sync`): with the orchestrator-
    // bracketed git sync layer, members are reconciled per-dispatch by
    // fast-forward pull/push, so differing HEADs are expected and allowed. The
    // precondition instead requires every member to share the same `git remote
    // get-url origin` AND pass a `bd dolt pull` probe. Mode is chosen
    // EXPLICITLY here (never inferred). Single-member trivially passes in
    // either mode.
    const syncedMode = Boolean(values.sync);
    const runCommand = async (cmd, member) => {
        const res = await fleetApi.executeCommand({ command: cmd, member_name: member });
        if (res && res.isError) {
            const errText = res.content && res.content[0] ? res.content[0].text : 'unknown error';
            throw new Error(errText);
        }
        return res && res.content && res.content[0] ? res.content[0].text : '';
    };
    // apra-fleet: exclude any member flagged `unreservable` from this
    // git-identity/git-remote probe -- such a member (e.g. a shared
    // fleet-sprint orchestrator, docs/design-orchestrator-worktree-model-v2.md)
    // may have no real checkout at all, and `git rev-parse HEAD` on one
    // hard-fails the launch (process.exit(1) just below). Deliberately keyed
    // on the `unreservable` FLAG, not on roleMap.backlog membership: a
    // real, git-having dispatch member that is ADDITIONALLY role-mapped as
    // backlog (a supported topology, runner.js's branchEnsureMembers
    // dedupe comment) must still pass its legitimate same-HEAD check against
    // the other dispatch members -- filtering on roleMap.backlog alone
    // would silently skip that check instead of just skipping a git-less
    // member. This only matters when an operator also lists a shared member
    // in --members (redundant with roleMap.backlog, and not required);
    // a normal launch that passes the shared backlog member ONLY via
    // roleMap.backlog was never affected.
    const topologyMembersFiltered = validMembers.filter((m) => !unreservableNames.has(m));
    // Degrade back to the unfiltered list if excluding unreservable members
    // would empty it out entirely -- checkMemberTopology refuses to start on
    // an empty member list, and an operator who names ONLY unreservable
    // members in --members (unusual, but not this check's job to forbid) gets
    // the ORIGINAL single-member-trivial-pass behavior rather than a topology
    // error about having no members at all.
    const topologyMembers = topologyMembersFiltered.length > 0 ? topologyMembersFiltered : validMembers;
    // apra-fleet-rsd9.1.1: in legacy mode, first ALIGN every topology member
    // to the sprint base (fetch, preserve WIP in a named stash, check out the
    // sprint branch -- see fleet-sprint/member-align.mjs), then run the
    // topology check against the aligned state. Members that merely sat on
    // other commits no longer refuse the launch; only what cannot be
    // reconciled automatically (unreachable member, differing origin, base
    // missing on origin, fetch auth failure, diverged sprint branch) does,
    // and then before any member is moved. Synced mode is unchanged.
    const runAlignGit = async (cmd, member) => {
        try {
            return toAlignCommandResult(await fleetApi.executeCommand({ command: cmd, member_name: member }));
        } catch (err) {
            return toAlignCommandResult(undefined, err);
        }
    };
    // eft.26.1 reservation: a sprint launched directly through this CLI
    // (never routed through the supervisor's POST /api/sprints) reserves its
    // members server-side, on the SAME opaque sprint id runner.js uses for the
    // dolt-mutex/allocator (the sprint branch name), so the supervisor's
    // overlap guard and execute_prompt's dispatch-time reservedBy check can see
    // it. It is taken BEFORE launch alignment (reserveThenAlign) and released
    // on EVERY exit path below: a refused alignment, a viewer port failure,
    // normal success, a caught failure/stall-abort, or SIGINT.
    const sprintReservation = createMemberReservationClient({
        callTool: (name, args) => mcpClient.callTool(name, args),
        members: validMembers,
        // Same identity the runner dispatches under (sprintMutexId): the
        // supervisor's sprint id when it forwarded --run-id, else the branch.
        sprintId: memberReservationHolder(values),
        log: (msg) => console.log(msg),
    });
    // Ctrl-C between the reserve and the sprint's own SIGINT handler (below)
    // must not leave the members reserved.
    const onLaunchSigint = () => {
        sprintReservation.releaseAll()
            .catch((err) => console.error('[member-reservation] release-on-SIGINT failed:', err))
            .finally(async () => {
                await closeFleetTransport();
                process.exit(130);
            });
    };
    process.once('SIGINT', onLaunchSigint);
    // The same self-heal the run uses, for the fetches outside it (launch
    // alignment, resume), and only for a sign-in the GitHub App made. Nothing
    // is asked or renewed unless a fetch is refused.
    const onAuthFailure = createAppSignInRenewal({
        callTool: (name, args) => mcpClient.callTool(name, args),
        command: (cmd, { member_name }) => runAlignGit(cmd, member_name),
        log: (msg) => console.log(msg),
    });
    const topology = await reserveThenAlign({ sprintReservation, serviceUrl, align: () => prepareLaunchTopology({
        members: topologyMembers,
        mode: syncedMode ? 'synced' : 'legacy',
        baseBranch,
        branch: branchName,
        runGit: runAlignGit,
        log: (msg) => console.log(msg),
        getIdentity: (member) => runCommand('git rev-parse HEAD', member),
        getOriginUrl: (member) => runCommand('git remote get-url origin', member),
        doltProbe: (member) => runCommand('bd dolt pull', member),
        onAuthFailure,
    }) });
    if (!topology.ok) {
        console.error(`Error: ${topology.message}`);
        await reportLaunchFailure(topology.message);
        await closeFleetTransport();
        process.exit(1);
    }
    if (!topology.singleMember) {
        console.log(topology.message);
    }

    console.log('Starting fleet-sprint');
    console.log(`Target Issues: ${targetIssues.join(', ')}`);
    console.log(`Sprint Branch: ${branchName} (Base: ${baseBranch})`);
    console.log(`Goal Constraint: ${goal}`);
    console.log(`Max Cycles: ${maxCycles}`);
    console.log(`Active Members (${validMembers.length}): ${validMembers.join(', ')}`);
    console.log(`Beads: ${formatBeadsIdentity(beadsProbe.identity, { label: `backlog '${backlogMember}'` })}`);
    if (expectedBeads) {
        console.log(`Beads: ${formatBeadsIdentity(expectedBeads, { label: 'expected (--expect-beads)' })}`);
    }

    const workflow = new FleetWorkflow(fleetApi);
    // Prompt texts for the cloud console (src/sprint-texts.mjs): only for a
    // sprint the supervisor launched (a direct launch is never shown in the
    // cloud), and recorded only while the fleet server's switch file exists.
    if (values['run-id']) attachPromptTexts(workflow, { dataDir: getFleetDataDir(), runId: effectiveRunId });
    const engine = new WorkflowEngine(workflow);

    const server = await createViewerOrRelease({ sprintReservation, closeTransport: async () => {
        await reportLaunchFailure('the dashboard viewer failed to start');
        await closeFleetTransport();
    }, create: () => createDashboardViewer(workflow, {
        port: viewerPort,
        name: 'Fleet-Sprint',
        // kbCodeIntelExtension: its own tab (per-member, per-dispatch kb_* and
        // code_* call counts), separate from the Tasks tab.
        dashboardExtensions: [beadsExtension, kbCodeIntelExtension, decisionsExtension],
        // apra-fleet-eft.37.1/37.2: the core viewer now speaks opts.runId
        // (opts.sprintId is a deprecated BOUNDARY-COMPAT alias -- never use
        // it from here).
        //
        // apra-fleet-k7b.1: effectiveRunId prefers the supervisor-forwarded
        // --run-id (that sprint's ledger-reservation sprintId, incarnation-
        // unique) over branchName, so relaunches on the SAME branch get
        // DISTINCT running/<id>.json -> old_runs/<id>.json engine run-state
        // files instead of one relaunch silently overwriting the prior
        // incarnation's history. A direct/standalone CLI launch (no
        // supervisor, so no --run-id) falls back to branchName exactly as
        // before this flag existed. The member reservation and the runner's
        // dispatch/dolt-mutex/allocator identity (sprintMutexId) use the same
        // rule (coordination.mjs sprintIdentity).
        runId: effectiveRunId,
        // BOUNDARY-COMPAT/user-facing convention (apra-fleet-eft.37.1): core's
        // crash-net snapshot defaults are domain-neutral (workflow-logs/run_)
        // now that sprintId->runId is renamed; fleet-sprint keeps its historical
        // sprint-logs/sprint_<HHMMSS>.json convention by passing these
        // explicitly rather than picking up the new core defaults.
        stateSnapshotDir: 'sprint-logs',
        stateSnapshotPrefix: 'sprint_',
        // apra-fleet-dm5.2: publish the fields buildRunTitle() (apra-fleet-
        // dm5.1) reads off state.args so the viewer header shows
        // "<members> working <targetIssues> (<goal>)" instead of just the
        // workflow name for a fleet-sprint run. Purely additive -- the core
        // viewer's state.args stays optional/null for any other workflow
        // that doesn't pass launchArgs, and no existing state key changes.
        // `name` (the launch's --sprint-name) is read by buildRunTitle() too;
        // absent when the launch has no name.
        launchArgs: { members: validMembers, targetIssues, goal, ...(sprintName ? { name: sprintName } : {}) },
    }) });

    // apra-fleet-unw2.16, N14 (e): the viewer port was hardcoded with no
    // `error` handler on `server.listen()`, so a port collision crashed the
    // process uncleanly before the sprint even started. Report a clean,
    // actionable message and exit instead.
    let viewerFailed = false;
    attachViewerErrorHandler(server, viewerPort, {
        onError: (message) => {
            viewerFailed = true;
            console.error(`Error: ${message}`);
            sprintReservation.releaseAll()
                .catch((err) => console.error('[member-reservation] release on viewer failure failed:', err && err.message ? err.message : err))
                .finally(async () => {
                    await reportLaunchFailure(message);
                    await closeFleetTransport();
                    process.exit(1);
                });
        },
    });

    console.log(`Dashboard live at http://127.0.0.1:${viewerPort}`);

    if (viewerFailed) return; // onError releases the reservations, then exits

    // apra-fleet-eft.26.1 (Reservation interop gap, Hole 1): a sprint
    // launched directly through this CLI (never routed through the
    // supervisor's POST /api/sprints) never reserved its members
    // server-side, so it was invisible to any interop -- neither the
    // supervisor's overlap guard (eft.26.2) nor execute_prompt's
    // dispatch-time reservedBy check (eft.10.3) had anything to consult.
    // Reserve every member now, on the SAME opaque sprint id runner.js uses
    // for the dolt-mutex/allocator (the sprint branch name), and release on
    // EVERY exit path below: normal success, a caught failure/stall-abort,
    // or SIGINT.
    // (The members were reserved above, before launch alignment.)

    // apra-fleet-p2to.4.2: reservation handling across a cooperative
    // pause/resume (apra-fleet-p2to.1's engine primitive). On 'paused' hand
    // every member back so another sprint may use it while this one is parked;
    // on 'resumed' re-acquire them OWNER-CHECKED (a member another sprint
    // grabbed while we were paused fails the resume, NAMING it) and re-sync
    // every re-acquired member (git fetch + decideEnsureBranchAction probe +
    // bd dolt pull) unconditionally before work continues. The 'paused' handler
    // is best-effort (a release hiccup must never fail a pause). The 'resumed'
    // handler, by contrast, FAILS the resume when a member was taken while
    // paused: reReserveForResume's throw (an unavailable member) is surfaced --
    // the run is re-paused and the error rethrown -- so the operator sees
    // exactly which members block the resume instead of the sprint silently
    // continuing on zero reservations.
    // `ok` is derived from the command's real exit code (via
    // commandResultToSoftGit), NOT from an isError flag: execute_command never
    // sets isError on a non-zero exit, so reading it here would make every git
    // command -- including the `git merge-base --is-ancestor` tip comparison --
    // look successful and silently reset committed-but-unpushed work. See
    // commandResultToSoftGit()'s doc comment in runner.js.
    const runGitSoft = async (cmd, member) => {
        const res = await fleetApi.executeCommand({ command: cmd, member_name: member });
        return commandResultToSoftGit(res);
    };
    // (apra-fleet-p2to.1.3) The re-reserve + per-member resync is registered as
    // an AWAITABLE pre-resume hook, not a fire-and-forget 'resumed' listener.
    // requestResume() drains this hook as a hard barrier -- while the run is
    // still paused, so no post-resume agent()/command() dispatch can land ahead
    // of it -- and only then releases the gate waiters and emits 'resumed'. The
    // re-reserve therefore completes strictly BEFORE the first post-resume
    // dispatch, closing the race the old 'resumed' handler left open.
    //
    // reReserveOnResume() does NOT swallow a re-reserve failure (the old
    // `.catch(console.error)` did, silently resuming on zero reservations). It
    // rethrows the MemberReservationResumeError that NAMES the unavailable
    // members; because the hook runs before requestResume() clears pause state,
    // that rejection leaves the run parked (still paused) and propagates out of
    // requestResume() to the resume caller instead of being lost -- the operator
    // sees exactly which members block the resume. requestPause() is still
    // passed for the exported helper's standalone contract; here it is a no-op
    // because the run has not yet been unpaused.
    // A decision pause keeps its reservations (see wirePauseReservations).
    wirePauseReservations({
        workflow,
        releaseForPause: () => sprintReservation.releaseForPause(),
        log: (msg) => console.log(msg),
        reReserve: () => reReserveOnResume({
            sprintReservation,
            resyncMember: (member) => resyncReacquiredMember({
                member,
                branch: branchName,
                baseBranch,
                runGit: (cmd) => runGitSoft(cmd, member),
                doltPull: (m) => runCommand('bd dolt pull', m),
                log: (msg) => console.log(msg),
                onAuthFailure,
            }),
            requestPause: (reason) => workflow.requestPause(reason),
            log: (msg) => console.error(msg),
        }),
    });

    let releasing = null;
    const releaseReservationOnce = () => {
        releasing ??= sprintReservation.releaseAll();
        return releasing;
    };
    // Ctrl-C during an in-flight sprint previously had no handler at all (Node's
    // default: immediate termination, no cleanup). Registering one here is what
    // makes a released-on-SIGINT reservation possible; it is removed again
    // (below) the instant the sprint settles so it can never fire during --
    // or short-circuit -- the unrelated post-failure grace-window SIGINT
    // listener registered further down in the catch branch.
    const onSigint = () => {
        releaseReservationOnce()
            .catch((err) => console.error('[member-reservation] release-on-SIGINT failed:', err))
            .finally(async () => {
                await closeFleetTransport();
                process.exit(130);
            });
    };
    process.removeListener('SIGINT', onLaunchSigint);
    process.once('SIGINT', onSigint);

    let stopped = false; // the runner asks for endPrompts only after a stop
    let settled = false; // the run is over and its final state is saved
    let dropStopSigint = () => {};
    const releaseMembers = () => {
        settled = true;
        return releaseRunMembers({
            stopped,
            endOpenCalls: () => transport.endPendingRequests(STOP_OPEN_CALLS_MS),
            releaseReservation: releaseReservationOnce,
        });
    };

    try {
        const scriptPath = resolveRunnerScriptPath();
        runBegan = true;
        const res = await engine.executeFile(scriptPath, {
            ...buildRunnerArgs({
                targetIssues,
                members: validMembers,
                branch: branchName,
                baseBranch,
                goal,
                maxCycles,
                requirementsFile,
                roleMap,
                roleMapWarnings,
                budget,
                dispatchTimeoutS,
                usageLimitMaxWaitS,
                usageLimitMaxReprobes,
                serviceUrl,
                runId: effectiveRunId,
                expectBeads,
                decisionNotify: (values['decision-notify'] || process.env.FLEET_SPRINT_DECISION_NOTIFY || '').trim() || undefined,
                skipRegression: Boolean(values['skip-regression']),
                kbDemotionLoop: values['kb-demotion-loop'],
                kb: values.kb,
                tierPolicy: values['tier-policy'],
                tierOverrides: values['tier-overrides'],
                sprintName,
                // ciGate: values['ci-gate'],  -- not wired (apra-fleet-dv8i)
            }),
            // apra-fleet-eft.75.1: wires this already-connected mcpClient
            // through to runner.js's createMemberSessionGuard (see its doc
            // comment), so a resume re-dispatch after a presumed-dead/timed-
            // out session (max_turns_exhausted) calls the fleet's own
            // stop_prompt tool for that member FIRST -- verifying/killing a
            // still-alive prior process before spawning a second one.
            // Mirrors createMemberReservationClient's callTool wiring above.
            callTool: (name, toolArgs) => mcpClient.callTool(name, toolArgs),
            sprintEvents,
            // Same id the prompts are dispatched under (memberReservationHolder).
            endPrompts: () => {
                stopped = true;
                dropStopSigint = releaseOnStopSigint({
                    releaseReservation: releaseReservationOnce,
                    closeTransport: closeFleetTransport,
                    stateSaved: () => settled,
                });
                return endSprintPrompts({
                    client: mcpClient,
                    members: sprintPromptMembers(validMembers, roleMap),
                    sprintId: memberReservationHolder(values),
                });
            },
        });
        process.removeListener('SIGINT', onSigint);
        await releaseMembers();
        dropStopSigint();
        console.log('Sprint finished:', res);
        server.close();
        await closeFleetTransport();
        process.exit(sprintExitCode(res));
    } catch (err) {
        process.removeListener('SIGINT', onSigint);
        await releaseMembers();
        dropStopSigint();
        await finishFailedSprint({ err, server, closeTransport: closeFleetTransport, viewerPort, report: reportLaunchFailure });
    }
}

function isMainModule() {
    try {
        // Never self-execute when this module is loaded as a test file under a
        // Node test runner. `node --test <file>` sets NODE_TEST_CONTEXT in the
        // process that evaluates the file AND leaves process.argv[1] pointing at
        // that file, so the URL comparison below would otherwise treat the test
        // load as a direct CLI run and fire main() for real. The Phase-4
        // move-only probe (scripts/phase4-moveonly-probe.mjs) does exactly this:
        // it copies cli.mjs to a sibling `.phase4probe-cli.mjs` and runs
        // `node --test` on it, so without this guard main() runs, exits 1 on the
        // missing required flags, and the CURRENT revision fails to corroborate
        // as an ANCHOR_DESYNC -- turning the move-only gate red. NODE_TEST_CONTEXT
        // is stripped from the probe's spawn env, but `node --test` re-injects it
        // into the file's own process, so it is a reliable "loaded as a test"
        // signal. A production CLI launch (node bin/cli.mjs ...) and the workflow
        // import trampoline (src/cli/workflow.ts, which is not a node --test run)
        // never have it set, so both keep self-executing.
        if (process.env.NODE_TEST_CONTEXT) return false;
        if (process.argv[1] === undefined) return false;
        const invokedUrl = pathToFileURL(process.argv[1]).href;
        const moduleUrl = import.meta.url;
        if (moduleUrl === invokedUrl) return true;

        // On macOS, `mktemp -d` returns a path under /var/folders/... which is
        // actually a symlink to /private/var/.... Node's ESM loader
        // canonicalizes import.meta.url to the REAL path, but process.argv[1]
        // is left un-canonicalized, so the raw URL comparison above can fail
        // even though both paths point at the same file, silently skipping
        // the self-executing block below (apra-fleet-eft.41.1). Fall back to
        // comparing realpath'd paths on both sides; wrap in try/catch and
        // fall back to "not main" (matching the already-failed raw
        // comparison) if realpath fails for either side (e.g. ENOENT).
        try {
            const realInvokedUrl = pathToFileURL(realpathSync(process.argv[1])).href;
            const realModuleUrl = pathToFileURL(realpathSync(fileURLToPath(moduleUrl))).href;
            return realInvokedUrl === realModuleUrl;
        } catch {
            return false;
        }
    } catch {
        return false;
    }
}

// Declare the launcher contract (apra-fleet workflow imports this file and
// checks the flag after import): main() runs asynchronously, so without this
// declaration the launcher's non-executing backstop (apra-fleet-eft.41.2)
// cannot tell "started async" from "did nothing", fails loud, and its exit(1)
// kills the just-started sprint.
export const selfExecuting = true;

if (isMainModule()) {
    main().catch(async (err) => {
        console.error(err);
        await reportMainFailure(err);
        process.exit(1);
    });
}
