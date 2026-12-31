import { EXECUTE_PROMPT_MAX_TURNS } from '@apralabs/apra-fleet-client';
import { createModelReporter } from './model-log.mjs';
import { policyFor, PRE_DISPATCH_STEPS_IN_BRACKET } from './role-policies.mjs';
import { receivesLongRunWait, longRunWaitNotice } from './long-run-wait.mjs';
import {
    isNonRetryableDispatchError,
    DETERMINISTIC_REJECTION_REASONS,
    isAuthDispatchError,
    PROJECT_REDIRECTS_MODEL_TRAFFIC_REASON,
    SECRET_DELIVERY_UNAVAILABLE_REASON,
    SECRET_DELIVERY_UNAVAILABLE_REMEDY,
    isPostDispatchSyncFailure,
    isInfraDispatchFailure,
    isUsageLimitDispatchError,
    usageLimitOf,
    isPermissionDeniedDispatchError,
    permissionDeniedOf,
    MemberPermissionDeniedError,
    isDoltCredentialFailure,
    DOLT_CREDENTIAL_FAILURE_CLASS,
    DOLT_CREDENTIAL_REMEDY,
    LlmAuthSelfHealFailedError,
    LLM_AUTH_SELF_HEAL_REMEDY,
} from './errors.mjs';
import { AgentOutputError, AgentDispatchError, FleetTransportError, WorkflowError } from '@apralabs/apra-fleet-workflow';
import { describeRefusedCall } from './member-provisioning.mjs';
import { redactCommandSecrets } from './vcs-providers/index.mjs';
import { redactUrlUserinfo } from './vcs-auth.mjs';

// =============================================================================
// apra-fleet-3swo.5.3 -- dispatchRole(ctx, roleName, opts): the ONE dispatch
// engine that executes a role's ladder from fleet-sprint/role-policies.mjs's
// data table, replacing the hand-written agent() ladders runner.js used to
// spell out once per role.
//
// WHAT MOVED HERE: for every role role-policies.mjs marks `migrated: true`,
// this module owns the whole ladder -- the agent() dispatch itself, the
// withGitSync(...) bracket around it, the withDispatchWatchdog(...) race, the
// max_turns-exhaustion resume, the bounded retry ladder (backoff, LLM-auth
// self-heal, non-retryable abort, post-dispatch-sync-failure abort), the
// bounded semantic-repair re-ask, and the degrade that decides what the
// caller gets back once the attempts are spent. runner.js keeps only what is
// genuinely NOT policy: the prompt text, the presentation labels, the runtime
// bindings a policy names, and what the caller does with the outcome.
//
// apra-fleet-3swo.5.4 finished the job on the DEGRADE side: the failure TEXT
// a degraded value carries used to arrive as a per-call `synthesizedNotes`
// map of note builders, i.e. six runner.js call sites each spelling out the
// same two sentences. It is now `degrade.noteTemplates` data in
// role-policies.mjs, rendered by renderDegradeNote() below -- ONE
// implementation of verdict/report fallback text for every role.
//
// WHY IT IS NOT A PASS-THROUGH: a dispatchRole that merely wrapped the
// original inline ladders would leave every behavioural axis duplicated per
// role, which is the condition role-policies.mjs was built to remove. There
// is exactly ONE agent() call site in this file, ONE withGitSync(...) bracket
// call and ONE withDispatchWatchdog(...) race; every per-role difference
// between them is read out of the policy row rather than written out again.
// fleet-sprint/inline-ladder-guard.mjs enforces the other half of that: a
// migrated role that still has an inline agent() ladder anywhere in the
// guarded-module set is a violation.
//
// EVERYTHING RUNNER-SIDE IS INJECTED, NEVER IMPORTED (same discipline as
// git-sync.mjs): agent(), withGitSync(), withDispatchWatchdog(), the member
// resolver, the session guard, the auth self-heal hook, the model-tier map,
// the budget map and the sprint's log() all arrive through `ctx`. This module
// deliberately never imports runner.js back -- runner.js imports it, so
// importing runner here would be a module cycle.
//
// TURN BASES live here rather than in runner.js because the dispatch that
// consumes them lives here. They keep their original runner.js NAMES
// (PLANNER_MAX_TURNS, ...) because role-policies.mjs records each policy's
// turn budget symbolically, by the name of the constant that supplies it --
// test/role-policies-table.test.mjs re-derives `maxTurns.value` by looking
// that name up in real source, so renaming one here would break that proof
// rather than silently drift.
// =============================================================================

// -----------------------------------------------------------------------------
// Turn bases. One per migrated ladder, named exactly as role-policies.mjs's
// `maxTurns.base` records them.
// -----------------------------------------------------------------------------

/** Planner turn base: it builds the whole epic DAG, so it gets a doer-sized budget. */
const PLANNER_MAX_TURNS = 500;
/** Plan-reviewer turn base: reviewer-sized, like every other review dispatch. */
const PLAN_REVIEWER_MAX_TURNS = 500;
/** Scoped replan planner turn base. */
const SCOPED_REPLAN_PLANNER_MAX_TURNS = 500;
/** Scoped replan plan-reviewer turn base. */
const SCOPED_REPLAN_REVIEWER_MAX_TURNS = 500;
/** Harvester turn base: it writes docs across the whole epic. */
const HARVESTER_MAX_TURNS = 500;
/** Deployer turn base: it runs real deploy commands per a runbook. */
const DEPLOYER_MAX_TURNS = 500;
/**
 * Regression turn base: one dispatch runs the target's whole regression
 * playbook, which can poll a long-running suite (roughly one turn per
 * liveness poll) for the better part of an hour.
 */
const REGRESSION_TEST_MAX_TURNS = 500;
/**
 * Integ turn base: a compliant runner spends ~1 turn per liveness poll, but a
 * real per-feature pass also spends fast, sub-poll turns, so the WALL-CLOCK
 * ceiling (max_total_s) is what should bind first on any progressing run.
 */
const INTEG_TEST_MAX_TURNS = 500;
/**
 * Final review turn base: it reads the full diff/evidence across an entire
 * epic's worth of closed tasks, and a timeout here flips a whole sprint's
 * outcome to FAIL.
 */
const FINAL_REVIEW_MAX_TURNS = 500;
/**
 * Per-round reviewer turn base: a full-cycle review can genuinely exhaust the
 * fleet's default turn budget, and a fresh retry deterministically hits the
 * same wall -- hence the explicit budget plus the same-session resume.
 */
const BASE_REVIEWER_MAX_TURNS = 500;
/**
 * Doer streak turn base. A streak runs a full impl+test+commit cycle, which is
 * categorically heavier than a one-shot prompt; the resume ladder escalates
 * from here by doubling, bounded by the row's resumeAttempts.
 */
const BASE_DOER_MAX_TURNS = 500;

/**
 * Every turn-base constant a policy's `maxTurns.base` may name, keyed by that
 * name. A policy naming a base absent from this map is a table/engine
 * mismatch and throws at dispatch time rather than silently dispatching with
 * no turn budget at all.
 */
export const TURN_BASES = Object.freeze({
    PLANNER_MAX_TURNS,
    PLAN_REVIEWER_MAX_TURNS,
    SCOPED_REPLAN_PLANNER_MAX_TURNS,
    SCOPED_REPLAN_REVIEWER_MAX_TURNS,
    HARVESTER_MAX_TURNS,
    DEPLOYER_MAX_TURNS,
    REGRESSION_TEST_MAX_TURNS,
    INTEG_TEST_MAX_TURNS,
    FINAL_REVIEW_MAX_TURNS,
    BASE_REVIEWER_MAX_TURNS,
    BASE_DOER_MAX_TURNS,
});

/**
 * The ladder's real timed backoff sleeps exist purely for production
 * busy-lock resilience; a hermetic mock run has no busy-lock to wait out, so
 * the harness sets this flag to exercise the full ladder LOGIC with zero
 * wall-clock. The delay values and the "waiting Ns" log line are unchanged
 * either way, so observable behaviour matches. Same env var the planner's
 * inline ladder read before this migration.
 */
function instantRetryBackoff() {
    return process.env.APRA_FLEET_MOCK_INSTANT_RETRY_BACKOFF === '1';
}

// -----------------------------------------------------------------------------
// Policy -> runtime resolution. Each function turns ONE policy field into the
// value the dispatch actually needs, and throws (rather than defaulting) when
// the table names something the engine cannot resolve.
// -----------------------------------------------------------------------------

/**
 * The member a dispatch routes to, resolved from `policy.member`:
 *   'role'      -- ctx.getMemberForRole(member.role)
 *   'pool-head' -- bindings[member.binding], a runner-local pool head
 *   'runtime'   -- bindings[member.binding], a runner-local binding
 *
 * @param {object} ctx
 * @param {{kind:string, role?:string, binding?:string}} member
 * @param {Record<string, any>} bindings
 * @returns {string}
 */
export function resolveMember(ctx, member, bindings = {}) {
    if (member && member.kind === 'role') return ctx.getMemberForRole(member.role);
    if (member && (member.kind === 'pool-head' || member.kind === 'runtime')) {
        const value = bindings[member.binding];
        if (value === undefined) {
            throw new Error(
                `dispatch-role: member binding '${member.binding}' was not supplied in opts.bindings -- a ` +
                `'${member.kind}'-kind member is a runner-local value the engine cannot resolve on its own.`
            );
        }
        return value;
    }
    throw new Error(`dispatch-role: unresolvable member kind ${JSON.stringify(member && member.kind)}.`);
}

/**
 * The model tier a dispatch is priced at, resolved from `policy.model`:
 *   'fixed'     -- ctx.fixedRoleTier[model.key], unless the caller passes a
 *                  per-dispatch tier as bindings.fixedTier (the per-round
 *                  reviewer, whose tier depends on the round's beads)
 *   'per-bead'  -- bindings[model.binding] (the doer's declared tier)
 *   'inherited' -- the tier of the dispatch this one continues: `inheritedTier`
 *                  (what the main dispatch was actually priced at) when the
 *                  caller has one, else the main policy's model resolved
 *                  against the same bindings (`mainModel`). Never silently
 *                  undefined when the original had a tier: an execute_prompt
 *                  call with no model runs on the server default.
 */
export function resolveModelTier(ctx, model, bindings = {}, inherit = {}) {
    if (!model) return undefined;
    if (model.kind === 'fixed') return bindings.fixedTier ?? ctx.fixedRoleTier[model.key];
    if (model.kind === 'per-bead') return bindings[model.binding];
    if (model.kind === 'inherited') {
        if (inherit.inheritedTier !== undefined) return inherit.inheritedTier;
        if (inherit.mainModel && inherit.mainModel.kind !== 'inherited') {
            return resolveModelTier(ctx, inherit.mainModel, bindings);
        }
        return undefined;
    }
    throw new Error(`dispatch-role: unresolvable model kind ${JSON.stringify(model.kind)}.`);
}

/**
 * A budget (`timeouts.timeoutS` / `timeouts.maxTotalS`) resolved from its
 * SYMBOLIC name against ctx.budgets. null means "pass nothing and take the
 * transport default", which is a policy value in its own right (streak
 * assignment), not a missing one.
 */
export function resolveBudget(ctx, name) {
    if (name === null || name === undefined) return undefined;
    const value = ctx.budgets ? ctx.budgets[name] : undefined;
    if (value === undefined) {
        throw new Error(`dispatch-role: policy names budget '${name}', which ctx.budgets does not supply.`);
    }
    return value;
}

/**
 * The turn budget a dispatch passes, resolved from `policy.maxTurns`:
 *   null       -- no max_turns at all (the transport default)
 *   'constant' -- TURN_BASES[base] * multiplier
 *   'runtime'  -- bindings[binding], computed per resume attempt
 */
export function resolveMaxTurns(maxTurns, bindings = {}) {
    if (!maxTurns) return undefined;
    if (maxTurns.kind === 'runtime') return clampMaxTurns(bindings[maxTurns.binding]);
    return clampMaxTurns(turnBaseValue(maxTurns.base) * maxTurns.multiplier);
}

/**
 * The ONE clamp every engine dispatch's max_turns goes through (runDispatch
 * and every resume/redispatch label read it via resolveMaxTurns): a computed
 * budget above what the execute_prompt tool accepts would be rejected at
 * schema validation, so it is capped at the client's exported maximum.
 * Non-numbers (undefined = transport default) pass through unchanged.
 */
export function clampMaxTurns(turns) {
    if (typeof turns !== 'number' || !Number.isFinite(turns)) return turns;
    return Math.min(turns, EXECUTE_PROMPT_MAX_TURNS);
}

/**
 * The max_turns a role's max-turns resume secondary actually sends (first
 * resume attempt), for resume labels: derived from the policy table through
 * the same clamp the dispatch uses, never recomputed by the caller.
 */
export function secondaryMaxTurns(roleName, bindings = {}) {
    const secondary = policyFor(roleName).secondary;
    return secondary ? resolveMaxTurns(secondary.maxTurns, bindings) : undefined;
}

function turnBaseValue(name) {
    const base = TURN_BASES[name];
    if (typeof base !== 'number') {
        throw new Error(
            `dispatch-role: policy names turn base '${name}', which is not one of TURN_BASES ` +
            `(${Object.keys(TURN_BASES).join(', ')}).`
        );
    }
    return base;
}

/**
 * The resume notice for a refusal whose every refused call maps to no
 * permission grant: names the refused call(s) and says no grant can ever
 * allow them, so the role re-runs each such step as a separate, plain
 * command. LLM-facing engine text -- generic, never target-specific.
 *
 * @param {string[]} actions the refused calls, e.g. 'Bash "a && b"'
 * @returns {string}
 */
export function unmappableRefusalResumeNotice(actions) {
    const list = (actions || []).filter(Boolean);
    const named = list.length ? list.map((a) => `- ${a}`).join('\n') : '- (the refused call was not named)';
    return 'Your last reply in this session cannot be used: these tool call(s) were refused, and no permission grant ' +
        'can ever allow them, so retrying them in the same form will be refused again:\n' +
        `${named}\n` +
        'Do not retry them as written. Run each step as a separate, plain command instead -- no chaining with ' +
        '&&, ||, ; or pipes, no loops, no command substitution, no backgrounding with &. Then finish your remaining ' +
        'work and return your final report exactly as the required output schema asks.';
}

/** The session id a failed dispatch's error reports, or null. */
function sessionIdOfError(err) {
    const id = err && err.details && err.details.sessionId;
    return typeof id === 'string' && id ? id : null;
}

/**
 * The resume argument, resolved from `policy.resumeArg`:
 *   'same-session'  -- opts.resumeSessionId, the EXPLICIT id of the session just
 *                      run (the failed dispatch's err.details.sessionId). NEVER
 *                      `true`: the server resolves `true` to the member's last
 *                      SUCCESSFUL session, which on a member shared by several
 *                      roles can be a reviewer's or planner's session. With no id
 *                      it yields false (the caller starts a fresh full-prompt
 *                      session instead of resuming)
 *   'fresh-session' -- false (a self-contained one-off instruction)
 *   'round-session' -- opts.resumeArg, the runner's per-round session lookup
 *   'worklist'      -- opts.resumeArg, the doer's per-worklist resume argument
 *   null/absent     -- false, NOT undefined (see below)
 *
 * NEVER RETURNS `undefined`. The dispatch below strips undefined options, so
 * an undefined here means the `resume` field is omitted from the payload
 * entirely -- and an omitted `resume` is not neutral: execute_prompt's own
 * default is `resume: true`, a best-effort reattachment to whatever session
 * that member last ran. A dispatch that never declared an intent to continue
 * anything would then silently inherit an unrelated, possibly enormous prior
 * context. Falling back to `false` states the safe intent explicitly instead
 * of letting the transport chain decide it. Every row of the policy table
 * also names its own resumeArg, so this fallback is a backstop for a future
 * row that forgets, not the table's working default.
 */
export function resolveResumeArg(resumeArg, opts) {
    if (!resumeArg) return false;
    if (resumeArg.kind === 'same-session') {
        return typeof opts.resumeSessionId === 'string' && opts.resumeSessionId ? opts.resumeSessionId : false;
    }
    if (resumeArg.kind === 'fresh-session') return false;
    // A runner-supplied argument: already `false` or an explicit session id at
    // every call site today. `?? false` keeps the never-undefined guarantee if
    // a caller ever omits it.
    return opts.resumeArg ?? false;
}

/**
 * A watchdog label, rebuilt from `policy.watchdog.label`'s segment list: a
 * plain string segment is literal text, an `{ expr }` segment is a runner
 * expression. The only expressions the table uses are turn-base arithmetic
 * (`PLANNER_MAX_TURNS * 2`), evaluated against TURN_BASES, so the watchdog's
 * kill-path identity stays owned by the policy table rather than passed in
 * as an opaque caller string.
 */
export function resolveWatchdogLabel(segments, bindings = {}) {
    return segments
        .map((segment) => {
            if (typeof segment === 'string') return segment;
            return String(evalLabelExpr(segment.expr, bindings));
        })
        .join('');
}

function evalLabelExpr(expr, bindings) {
    if (Object.prototype.hasOwnProperty.call(bindings, expr)) return bindings[expr];
    const m = /^([A-Za-z_$][\w$]*)(?:\s*\*\s*(\d+))?$/.exec(String(expr).trim());
    if (m && Object.prototype.hasOwnProperty.call(TURN_BASES, m[1])) {
        return clampMaxTurns(m[2] ? TURN_BASES[m[1]] * Number(m[2]) : TURN_BASES[m[1]]);
    }
    throw new Error(
        `dispatch-role: watchdog label expression ${JSON.stringify(expr)} is neither a supplied binding nor ` +
        'turn-base arithmetic over TURN_BASES.'
    );
}

/**
 * The schema object a dispatch validates its output against. Policies record
 * a schema by NAME ('planReviewerVerdict'); ctx.schemas maps that name to the
 * real contracts.mjs schema, so this module never imports the contracts and a
 * policy naming an unknown schema fails loudly instead of dispatching
 * unvalidated.
 */
function resolveSchema(ctx, schemaName) {
    if (!schemaName) return undefined;
    const schema = ctx.schemas ? ctx.schemas[schemaName] : undefined;
    if (!schema) {
        throw new Error(`dispatch-role: policy names schema '${schemaName}', which ctx.schemas does not supply.`);
    }
    return schema;
}

// -----------------------------------------------------------------------------
// Degrade: what the caller gets back once a ladder's attempts are spent, per
// role-policies.mjs's DEGRADE_KINDS.
// -----------------------------------------------------------------------------

/** Every constructor NAME on an error's prototype chain, nearest first. */
function errorClassNames(err) {
    const names = [];
    for (let proto = err; proto; proto = Object.getPrototypeOf(proto)) {
        const name = proto.constructor && proto.constructor.name;
        if (name) names.push(name);
        if (name === 'Error') break;
    }
    return names;
}

/**
 * Classifies a ladder failure into one of role-policies.mjs's ERROR_CLASSES.
 * The first two are universal:
 *   'schema'   -- AgentOutputError: agent()'s own bounded schema-repair loop
 *                 was exhausted, so no schema-valid output ever arrived;
 *   'dispatch' -- AgentDispatchError/FleetTransportError: the dispatch channel
 *                 itself failed (a dropped transport is exactly as transient
 *                 and non-schema as a dispatch error -- neither may abort the
 *                 whole sprint);
 *   null       -- anything else, i.e. an unrecognised error class.
 *
 * The remaining three exist only for the roles whose POLICY asks for them,
 * which is what keeps them variances-as-data rather than engine branches:
 *   'infra'    -- `degrade.classifiesInfraFailures` (the integ runner): a
 *                 dispatch that produced no result envelope at all is not a
 *                 test verdict and must never be recorded as one.
 *   'dispatch' -- also any class named in `degrade.extraDispatchErrors` (the
 *                 per-round reviewer's own read-side sync-bracket failures).
 *   'sync'     -- `degrade.classifiesSyncFailures` (the regression phase):
 *                 the git/beads sync AROUND the dispatch failed, which for
 *                 the one phase whose whole job is mutating beads is a
 *                 routine outcome worth reporting distinctly.
 *   'unknown'  -- `degrade.classifiesUnrecognisedErrors` (the regression
 *                 catch-all): even an unrecognised class gets a degrade path
 *                 rather than aborting an informational phase.
 *   'credential' -- an `extraDispatchErrors` sync error the sync layer
 *                 classified as a VCS credential failure
 *                 (isDoltCredentialFailure). Never degraded: the ladder logs
 *                 it as a typed infrastructure line with its remedy and
 *                 rethrows it.
 *
 * Called with no policy it behaves exactly as the two-class version did.
 *
 * @param {Error} err
 * @param {object} [policy] the ROLE_POLICIES row whose degrade is in force
 */
export function classifyLadderError(err, policy) {
    const degrade = policy ? policy.degrade : null;
    if (err instanceof AgentOutputError) return 'schema';
    // BEFORE the generic dispatch class: an infra failure IS an
    // AgentDispatchError, and the whole point of the class is telling the two
    // apart for the one role that must not conflate them.
    if (degrade && degrade.classifiesInfraFailures
        && err instanceof AgentDispatchError && isInfraDispatchFailure(err)) {
        return 'infra';
    }
    if (err instanceof AgentDispatchError || err instanceof FleetTransportError) return 'dispatch';
    if (degrade && degrade.extraDispatchErrors.length > 0) {
        const names = errorClassNames(err);
        if (degrade.extraDispatchErrors.some((name) => names.includes(name))) {
            // A sync-bracket error whose cause is a VCS credential the member
            // could not present is not a blip to degrade over: it is its own
            // class, which the ladder logs and rethrows (never fabricated).
            return isDoltCredentialFailure(err) ? 'credential' : 'dispatch';
        }
    }
    if (degrade && degrade.classifiesSyncFailures
        && (isPostDispatchSyncFailure(err) || err instanceof WorkflowError)) {
        return 'sync';
    }
    if (degrade && degrade.classifiesUnrecognisedErrors) return 'unknown';
    return null;
}

/**
 * Thrown by the engine itself when a SCHEMA-VALID result is rejected by the
 * caller's own semantic validator under `retry.retryOnInvalidResult`. It is
 * never surfaced to the caller: the ladder either retries the attempt or
 * converts it through `opts.onResultRejected`.
 */
export class LadderResultRejectedError extends Error {
    constructor(reason) {
        super(`dispatch-role: the ladder's result was rejected by its own validator (${reason}).`);
        this.name = 'LadderResultRejectedError';
        this.reason = reason;
    }
}

/**
 * The value a degrade fabricates for one failed attempt, from
 * `policy.degrade`. Only 'synthesized-verdict' fabricates anything on the
 * planning side: 'fallback-value', 'defer-to-next-cycle' and 'non-approval'
 * all hand the caller `null` and let it apply its own deterministic fallback
 * (selectStreaks' one-bead-per-streak grouping; deferring the flagged beads
 * to the next cycle; treating the scoped round as not approved).
 *
 * `degrade.marker` is stamped on every synthesized value so a degraded result
 * is never mistaken for a genuine one, and `degrade.neverSynthesizes` is what
 * role-policies-table.test.mjs holds this shape to: no degrade path anywhere
 * may fabricate an approval.
 */
function synthesizeDegradedValue(policy, opts, err, errorClass) {
    const degrade = policy.degrade;
    // `degrade.classes` -- not the degrade KIND -- decides whether this
    // ladder fabricates anything for THIS error class. A ladder that
    // recognises a class but does not list it (streak assignment's
    // 'fallback-value', the scoped replan's 'defer-to-next-cycle') hands the
    // caller null on purpose.
    if (!degrade.synthesized || !degrade.classes.includes(errorClass)) return null;
    const value = { ...degrade.synthesized, [degrade.notesField]: renderDegradeNote(policy, err, errorClass) };
    if (degrade.marker) value[degrade.marker] = true;
    return value;
}

/**
 * apra-fleet-3swo.5.4: the ONE place a degraded value's failure TEXT is
 * built, for every role.
 *
 * Each runner.js dispatch site used to hand the engine its own map of
 * per-class note builders, so six call sites carried six near-identical
 * copies of the same two sentences and any change to the wording had six
 * places to drift. The wording is now `degrade.noteTemplates` DATA in
 * role-policies.mjs and this function is the only thing that reads it.
 *
 * A class the ladder fabricates for but has no template for THROWS rather
 * than falling back to a generic sentence: a silent generic note is exactly
 * how a role's distinct degrade text (the regression phase's "may not have
 * reached the shared remote") would quietly disappear while every test that
 * only checks `typeof notes === 'string'` kept passing.
 *
 * `{message}` falls back to String(err) so a non-Error throw (which only the
 * regression catch-all's 'unknown' class can even reach) still reads as
 * something rather than as an empty note.
 */
function renderDegradeNote(policy, err, errorClass) {
    const { noteTemplates } = policy.degrade;
    const template = noteTemplates && noteTemplates[errorClass];
    if (typeof template !== 'string') {
        throw new Error(
            `dispatch-role: policy '${policy.role}' fabricates a value for error class '${errorClass}' but records ` +
            'no degrade.noteTemplates entry for it -- add the template to role-policies.mjs rather than letting the ' +
            'degrade write an empty note.'
        );
    }
    return template.replace(/\{(message|name)\}/g, (_, field) => {
        if (field === 'name') return String((err && err.name) || 'Error');
        const message = err && err.message;
        return message ? String(message) : String(err);
    });
}

/**
 * The DEGRADE_STEPS a policy runs on each attempt that degrades (as opposed
 * to `postResult`, which runs only after a SUCCESSFUL attempt). The one step
 * today: none is registered (reviewers start fresh every round).
 */
async function runDegradeSteps(ctx, policy, err, errorClass) {
    for (const step of policy.degrade.steps) {
        const hook = ctx.steps && ctx.steps[step];
        if (typeof hook !== 'function') {
            throw new Error(`dispatch-role: policy names degrade step '${step}', which ctx.steps does not supply.`);
        }
        await hook({ policy, error: err, errorClass });
    }
}

/**
 * Normalizes an onLlmAuthFailure() result to `{ healed: true }` or
 * `{ healed: false, reason, cause, remedy }`. The callback's contract is the
 * structured outcome (createLlmAuthSelfHealCallback); a bare boolean from an
 * injected callback is still honoured. Anything else is NOT healed: a heal
 * must say so explicitly before a dispatch is retried on it.
 * @param {unknown} result
 */
const DEFAULT_LLM_AUTH_HEAL_CAUSE = 'provision_llm_auth did not heal the LLM auth failure';

function normalizeLlmAuthHealOutcome(result) {
    if (result === true) return { healed: true };
    if (result && typeof result === 'object' && result.healed === true) return { healed: true };
    const o = result && typeof result === 'object' ? result : {};
    return {
        healed: false,
        reason: typeof o.reason === 'string' && o.reason ? o.reason : 'not_healed',
        cause: typeof o.cause === 'string' && o.cause ? o.cause : DEFAULT_LLM_AUTH_HEAL_CAUSE,
        remedy: typeof o.remedy === 'string' && o.remedy ? o.remedy : LLM_AUTH_SELF_HEAL_REMEDY,
    };
}

/**
 * Runs the ladder's one bounded LLM-auth self-heal for `err`. Resolves true
 * when the heal healed (the caller retries). When it did not, the heal is
 * TERMINAL for this ladder: logs the cause and remedy, then throws
 * LlmAuthSelfHealFailedError -- no success log, no backoff wait, no further
 * attempt. Only ladders that abort on a non-retryable error (the role is
 * required for correctness) throw; with `throwOnFail: false` (degrading
 * ladders) it logs loudly and resolves false so the caller ends the ladder
 * and degrades as before.
 */
async function healLlmAuthOrThrow(ctx, { member, roleLabel, err, throwOnFail = true }) {
    const outcome = normalizeLlmAuthHealOutcome(await ctx.onLlmAuthFailure({
        member, label: `${roleLabel} dispatch`, error: err.message,
    }));
    if (outcome.healed) return true;
    // provision_llm_auth skips local members, so a local member's remedy (and
    // the default cause) never tells the operator to run it.
    if (await resolveKindSafe(ctx, member) === 'local') {
        outcome.remedy = llmAuthFixText('local');
        if (outcome.cause === DEFAULT_LLM_AUTH_HEAL_CAUSE) outcome.cause = 'the LLM auth failure was not healed';
    }
    const message = `${roleLabel} dispatch threw a non-retryable error (auth): ${err.message} -- `
        + `LLM auth self-heal failed for member '${member}': ${outcome.cause}. Not retrying. Remedy: ${outcome.remedy}.`;
    ctx.log(message);
    if (!throwOnFail) return false;
    throw new LlmAuthSelfHealFailedError(message, {
        member,
        roleLabel,
        reason: outcome.reason,
        healCause: outcome.cause,
        remedy: outcome.remedy,
        cause: err,
    });
}

// -----------------------------------------------------------------------------
// The engine.
// -----------------------------------------------------------------------------

/**
 * Runs `roleName`'s dispatch ladder exactly as role-policies.mjs describes it.
 *
 * @param {object} ctx runner-supplied primitives (see this file's header):
 *   agent, withGitSync, withDispatchWatchdog, log, getMemberForRole,
 *   memberSessionGuard, onLlmAuthFailure, fixedRoleTier, budgets, schemas,
 *   isNoMutationDispatchFailure, invalidateAllBeadsCache, steps.
 * @param {string} roleName a key of ROLE_POLICIES.
 * @param {object} opts per-call values the policy deliberately does not carry:
 *   prompt           -- the built prompt (required)
 *   resumePrompt     -- the prompt a 'max-turns-resume' secondary sends
 *   repairPrompt     -- (reason) => prompt, for a 'semantic-repair-re-ask'
 *   validate         -- (value) => { ok, reason, result }: the semantic
 *                       validation `postResult: ['select-streaks-validate']`
 *                       names. Its `result` comes back as `validation`.
 *   resumeArg        -- runtime value for a 'round-session'/'worklist' resumeArg
 *   onSessionId      -- session-id recorder
 *   bindings         -- runner-local values a policy names by binding
 *   roleLabel        -- human role name used in this engine's log lines
 *   label/resumeLabel/repairLabel -- presentation labels (NOT policy: see
 *                       role-policies.mjs's "deliberately out of scope" note)
 *   attemptOptions   -- ({ attempt, skipPreDispatchSync }) => extra withGitSync options
 *   onDispatchWindow -- async ('before'|'after') => void, fired inside the
 *                       git-sync bracket right before/after the agent call
 *   afterAttempt     -- async (value) => void, run INSIDE the attempt's try so
 *                       a failure in it is classified by the same ladder
 *   onResultRejected -- (reason) => Error, the error a `retryOnInvalidResult`
 *                       ladder throws once its budget is spent on results its
 *                       own validator keeps rejecting
 *   prepare          -- async ({dispatch, resumeAttempt}) => {prompt, label,
 *                       resumeArg, bindings}: per-dispatch values that are only
 *                       knowable INSIDE the git-sync bracket, after this
 *                       dispatch's in-bracket pre-dispatch steps have run (the
 *                       doer's streak narrows when the claim finds beads another
 *                       sprint already holds, and its prompt/label/tier follow)
 *   bindings         -- runner-local values a policy names by binding; a
 *                       FUNCTION ({resumeAttempt}) => bindings when a value
 *                       differs per resume (the doer's escalating turn budget)
 * @returns {Promise<{ok:boolean, value:any, error:Error|null, degraded:boolean,
 *                    inconclusive:{reason:string,message:string}|null,
 *                    attempts:number, resumesIssued:number,
 *                    stepResults:Record<string,any>, validation:any}>}
 */
const LLM_AUTH_HEAL_FAILED_MARKER = 'LLM auth heal failed';

/** The LLM-auth fix wording for a member kind. provision_llm_auth skips local members, so it is remote-only. */
export function llmAuthFixText(memberKind) {
    return memberKind === 'local'
        ? 'log in again interactively in the LLM CLI on this host (for Claude: /login); or provision an API key'
        : 're-login on the source machine with /login, then provision_llm_auth; or provision an API key';
}

async function resolveKindSafe(ctx, member) {
    try {
        return typeof ctx.memberKind === 'function' ? await ctx.memberKind(member) : 'remote';
    } catch {
        return 'remote';
    }
}

export async function dispatchRole(ctx, roleName, opts = {}) {
    // Destructured so this module's ONE dispatch reads `agent(` -- the literal
    // token dispatch-safety-guard.mjs and inline-ladder-guard.mjs scan for. A
    // `ctx.agent(` call would fall outside both guards' call-site regexes and
    // leave this file's only dispatch silently unguarded.
    const { agent } = ctx;
    // ctx.policies: the table this run reads its row from, defaulting to the
    // real frozen ROLE_POLICIES. It exists so a test can splice ONE field of
    // ONE row and observe the engine behave differently -- which is the only
    // way to prove a per-role variance (the integ INCONCLUSIVE record, the
    // regression catch-all, the final-review heal short-circuit, the
    // deployer's pre-dispatch prompt invariant) is really driven by POLICY
    // DATA rather than by a branch in this file that happens to agree with
    // the table. Production never passes it.
    const policy = ctx.policies ? policyFor(roleName, ctx.policies) : policyFor(roleName);
    /**
     * The runner-local values a policy names by binding. A FUNCTION when a
     * value differs per resume attempt -- the doer's escalating turn budget is
     * computed from the attempt number, so the table records it as a
     * 'runtime' turn budget and the runner supplies the arithmetic.
     */
    const bindingsFor = (resumeAttempt = 0) => (typeof opts.bindings === 'function'
        ? opts.bindings({ resumeAttempt })
        : (opts.bindings || {}));
    const bindings = bindingsFor(0);
    const member = resolveMember(ctx, policy.member, bindings);
    const roleLabel = opts.roleLabel || policy.role;
    const retry = policy.retry;
    const backoffMs = retry.backoffMs;
    const attempts = retry.attempts;

    // --- ONE dispatch, however the policy shapes it ------------------------
    // Every per-dispatch difference (member, persona, tier, budgets, turn
    // budget, schema, resume argument) is resolved from the policy row rather
    // than written out again per role. member_name is spelled at the call site
    // itself, never folded into `options`, because dispatch-safety-guard.mjs
    // requires every agent() call site to name its member explicitly.
    //
    // EVERYTHING IS RESOLVED INSIDE `invoke`, i.e. INSIDE the git-sync bracket
    // when there is one. That matters for exactly one reason, and it is a real
    // one: an in-bracket pre-dispatch step can CHANGE what the dispatch should
    // say. The doer claims its beads after the bracket's D-pull, which is what
    // reveals that another sprint already holds some of them; the streak
    // narrows, and its prompt, its label and the tier it is priced at all
    // follow. Resolving options before the bracket opened would dispatch the
    // pre-claim scope.
    // The tier the main dispatch of this role was priced at (see runDispatch).
    let pricedTier;
    // The bead scope whose operator decisions were appended to a dispatched
    // prompt (ctx.decorateRolePrompt); reported to ctx.onDecisionsDelivered
    // only when the dispatch succeeds.
    let decisionDeliveryScope;
    const runDispatch = (dispatch, defaultPrompt, defaultLabel, attemptOpts, extra = {}) => {
        // `bracketInfo` is what the git-sync bracket's pre-dispatch sync
        // handed over (withGitSync passes it; an unwrapped dispatch gets none).
        const invoke = async (bracketInfo) => {
            // In-bracket pre-dispatch steps, then the caller's own preparation.
            const inBracket = await runPreDispatchSteps(ctx, dispatch, member, opts, extra, 'in-bracket');
            if (inBracket) return inBracket.value;
            const prepared = opts.prepare ? { ...(await opts.prepare({ dispatch, ...extra })) } : {};
            // A fresh-session fallback (no explicit session id to resume) must
            // never carry a resume argument, whatever prepare offered.
            if (extra.freshSession) prepared.resumeArg = false;
            // The unmappable-refusal resume's notice is ALWAYS delivered, even
            // by a caller whose prepare() does not place it itself.
            if (extra.refusalNotice && typeof prepared.prompt === 'string' && !prepared.prompt.includes(extra.refusalNotice)) {
                prepared.prompt = `${extra.refusalNotice}\n\n${prepared.prompt}`;
            }
            const localBindings = { ...bindingsFor(extra.resumeAttempt || 0), ...(prepared.bindings || {}) };
            const localOpts = {
                ...opts,
                ...(prepared.resumeArg !== undefined ? { resumeArg: prepared.resumeArg } : {}),
                resumeSessionId: extra.resumeSessionId || null,
            };
            const resolvedTier = resolveModelTier(ctx, dispatch.model, localBindings, {
                inheritedTier: pricedTier, mainModel: policy.model,
            });
            // Remember what the main dispatch was priced at so every later
            // resume/re-dispatch of this role continues on the SAME tier.
            if (dispatch.model && dispatch.model.kind !== 'inherited' && resolvedTier !== undefined) pricedTier = resolvedTier;
            const modelReporter = createModelReporter();
            const options = {
                agentType: dispatch.agentType ?? undefined,
                model: resolvedTier,
                timeout_s: resolveBudget(ctx, dispatch.timeouts.timeoutS),
                max_total_s: resolveBudget(ctx, dispatch.timeouts.maxTotalS),
                max_turns: resolveMaxTurns(dispatch.maxTurns, localBindings),
                schema: resolveSchema(ctx, dispatch.schema),
                resume: resolveResumeArg(dispatch.resumeArg, localOpts),
                onSessionId: opts.onSessionId,
                // Reports the model id the server says served this dispatch
                // (null when it reports none) and where it came from; logged
                // once it settles.
                onModelId: modelReporter.onModelId,
                label: prepared.label ?? defaultLabel,
                // Engine-internal: bead ids, tierReason and escalations for the
                // per-dispatch tier log line (stripped by the runner's agent()).
                tier_context: typeof opts.tierContext === 'function' ? opts.tierContext() : opts.tierContext,
                // Strict permission handling: a refused tool call fails the
                // dispatch (permission_denied) so no role trusts a result made
                // without the refused tool's output, and the progressive heal
                // (onPermissionDenied) can grant the missing permission.
                fail_on_permission_denial: true,
            };
            for (const key of Object.keys(options)) {
                if (options[key] === undefined) delete options[key];
            }
            // The watchdog fills in renew() below; the KB auth keeper calls it
            // to give its heal and resume their own budget.
            const watchdogLease = {};
            // Pre-dispatch work that must not count against the watchdog
            // budget (the KB auth keeper's token push): awaited before the
            // agent() call, so before the race starts.
            if (typeof ctx.beforeAgentDispatch === 'function') {
                await ctx.beforeAgentDispatch({ member, lease: watchdogLease });
            }
            // Window hook: 'before' fires AFTER the bracket's pre-dispatch
            // sync and 'after' BEFORE its post-dispatch sync, so a caller
            // comparing the member's checkout across the window never sees a
            // tip moved by another lane's push being merged in or out.
            // The engine-stated wait limit for long-running commands, derived
            // from the SAME timeout_s this dispatch passes, so the role prompt
            // and the inactivity watchdog cannot disagree (long-run-wait.mjs).
            // APPENDED, never prepended: callers and the transport identify a
            // prompt by its opening text.
            let dispatchedPrompt = prepared.prompt ?? defaultPrompt;
            // Operator decisions (decision-binding.mjs): the runner injects
            // ctx.decorateRolePrompt, which appends the binding "Operator
            // decisions" block for a decision-aware role when a decision
            // touches this dispatch's beads (bead-scoped roles) or the sprint
            // (sprint-wide roles). No decision: the prompt is unchanged.
            if (typeof ctx.decorateRolePrompt === 'function' && typeof dispatchedPrompt === 'string') {
                const scoped = Array.isArray(opts.usageBeadIds) && opts.usageBeadIds.length > 0
                    ? opts.usageBeadIds
                    : (options.tier_context && Array.isArray(options.tier_context.beadIds) ? options.tier_context.beadIds : null);
                dispatchedPrompt = ctx.decorateRolePrompt(roleName, dispatchedPrompt, { beadIds: scoped });
                decisionDeliveryScope = scoped;
            }
            // A retry whose pre-dispatch reset salvaged the killed attempt's
            // work: say whether it was restored into the checkout or must be
            // restored by the agent from the named local ref. APPENDED, like
            // the wait notice below.
            const salvageNotice = bracketInfo && bracketInfo.salvageRestore && bracketInfo.salvageRestore.notice;
            if (salvageNotice && typeof dispatchedPrompt === 'string' && !dispatchedPrompt.includes(salvageNotice)) {
                dispatchedPrompt = `${dispatchedPrompt}\n\n${salvageNotice}`;
            }
            if (receivesLongRunWait(dispatch.agentType) && typeof options.timeout_s === 'number' && typeof dispatchedPrompt === 'string') {
                const notice = longRunWaitNotice(options.timeout_s);
                if (notice) dispatchedPrompt = `${dispatchedPrompt}\n\n${notice}`;
            }
            if (opts.onDispatchWindow) await opts.onDispatchWindow('before');
            // policy.unvalidatedTextFallback: the role's real work is not in
            // its reply, so its invalid replies are kept (used below), and it
            // is re-asked only in the session that did the work: a fresh one
            // would get the whole prompt again and could do the work twice.
            const invalidReplies = [];
            const inFlight = agent(dispatchedPrompt, {
                ...options,
                ...(policy.unvalidatedTextFallback ? { onInvalidOutput: (text) => invalidReplies.push(text), repairOnlyInSession: true } : {}),
                watchdogLease,
                member_name: member,
            });
            // Raced against a client-side watchdog so a frozen-but-alive
            // member session can never leave this await silently hanging past
            // its budget -- needed in ADDITION to the server-side timeouts.
            // One line per settled dispatch (first dispatch and every resume or
            // re-dispatch): requested tier and the model id actually used (and
            // whether the provider reported it or it is only the resolved
            // alias), or 'unknown' when none was reported -- never omitted.
            const logModel = (err) => {
                ctx.log(
                    `${roleLabel}: dispatch '${options.label ?? defaultLabel ?? roleLabel}' on member '${member}' -- ` +
                    `requested tier ${resolvedTier ?? 'none'}, ${modelReporter.describe(err)}`
                );
            };
            const loggedInFlight = inFlight.then((v) => { logModel(); return v; }, (e) => { logModel(e); throw e; });
            const raced = !dispatch.watchdog.armed
                ? loggedInFlight
                : ctx.withDispatchWatchdog(loggedInFlight, {
                    timeoutS: resolveBudget(ctx, dispatch.watchdog.timeoutS),
                    member,
                    label: resolveWatchdogLabel(dispatch.watchdog.label, localBindings),
                    log: ctx.log,
                    lease: watchdogLease,
                });
            // Once the role HAS replied, a reply that never validates, or a
            // repair round that fails to dispatch or outlives the watchdog,
            // resolves to its raw replies instead of failing -- and so
            // repeating -- the work. Applied to the settled race, so the
            // watchdog's own timeout is covered too.
            const settled = !policy.unvalidatedTextFallback ? raced : raced.catch(async (err) => {
                const fallsBack = invalidReplies.length > 0
                    && (err instanceof AgentOutputError || err instanceof AgentDispatchError || err instanceof FleetTransportError);
                if (!fallsBack) throw err;
                const replies = [...invalidReplies];
                ctx.log(
                    `WARN: ${roleLabel}: the dispatch did its work but never returned a valid JSON result (${err.message}) -- ` +
                    `continuing with its reply text (${replies.length} repl${replies.length === 1 ? 'y' : 'ies'}); ` +
                    'a status or decision it reported is honoured only if it can be read from that text.'
                );
                // The abandoned repair round may still be running: stop it, so
                // it cannot write beads next to whatever is dispatched next.
                if (err.details && err.details.reason === 'watchdog_timeout') await runPreDispatchSteps(ctx, { preDispatch: ['kill-stale-session'] }, member);
                return replies;
            });
            if (!opts.onDispatchWindow) return settled;
            const windowResult = await settled;
            await opts.onDispatchWindow('after');
            return windowResult;
        };
        // `dispatch.bracket`, not `policy.bracket`: a secondary dispatch
        // inherits its main dispatch's bracket by spread today, but reading it
        // off the dispatch actually being run is what keeps that an inherited
        // DEFAULT rather than a hard-wired assumption the table cannot
        // override.
        if (!dispatch.bracket.wrapped) return invoke();
        return ctx.withGitSync(member, dispatch.bracket.pushCode === true, invoke, {
            pushBeads: dispatch.bracket.pushBeads === true,
            ...(attemptOpts || {}),
        });
    };

    // --- one ATTEMPT: the main dispatch, plus the resume it may need --------
    // TWO conditions reach the SAME secondary dispatch, and the policy says
    // which of them this ladder honours:
    //   retry.maxTurnsResume       -- the turn budget was spent. Universal.
    //   retry.infraResumeAttempts  -- the member CLI died mid-turn and lost
    //                                 its result envelope, so the run may have
    //                                 made real progress and merely failed to
    //                                 report it. The integ runner alone, and
    //                                 bounded at one recovery.
    const runAttempt = async (attemptOpts) => {
        const preShortCircuit = await runPreDispatchSteps(ctx, policy, member, opts, {});
        if (preShortCircuit) return preShortCircuit.value;
        try {
            return await runDispatch(policy, opts.prompt, opts.label, attemptOpts);
        } catch (err) {
            const secondary = policy.secondary;
            const isTurnExhaustion = err instanceof AgentDispatchError
                && err.details && err.details.reason === 'max_turns_exhausted';
            const isInfra = err instanceof AgentDispatchError && isInfraDispatchFailure(err);
            const resumesOnExhaustion = retry.maxTurnsResume && isTurnExhaustion;
            const resumesOnInfra = retry.infraResumeAttempts > 0 && isInfra && !isTurnExhaustion;
            if (!secondary || secondary.kind !== 'max-turns-resume' || (!resumesOnExhaustion && !resumesOnInfra)) {
                throw err;
            }
            // A BOUNDED ladder of resumes, not a single one: retry.resumeAttempts
            // says how many, and retry.turnEscalation='double' is performed by
            // the runtime turn budget the policy names (the runner's bindings
            // thunk is handed the attempt number). A resume that fails for any
            // reason OTHER than spending its turns again is not something more
            // turns can fix, so the escalation stops there.
            let resumeAttempt = 0;
            let lastResumeErr = err;
            // The EXPLICIT id of the session the failed dispatch ran in. A
            // resume targets exactly this id; with none, the resume becomes a
            // fresh session carrying the FULL role prompt (never resume: true,
            // which could reattach another role's session on a shared member).
            let resumeSessionId = sessionIdOfError(err);
            // The id of a session the server answered session_not_found for
            // (named in the fresh-fallback log), or null.
            let lostSessionId = null;
            while (resumeAttempt < Math.max(retry.resumeAttempts, resumesOnInfra ? 1 : 0)) {
                resumeAttempt += 1;
                const freshFallback = !resumeSessionId;
                // A resume follows an agent that DID run (max_turns_exhausted is
                // a resumable partial-work case, not a no-mutation failure), so
                // it always runs the full pre-dispatch sync -- no attemptOpts.
                //
                // Run BEFORE announcing the resume: a pre-dispatch step may find
                // the work already DONE (the doer's 'verify-streak-closed': a
                // streak whose beads all closed before the turn limit hit is a
                // success that merely missed its VERIFY checkpoint), and
                // announcing a resume that never happens reads as a wasted
                // dispatch in the log.
                const shortCircuit = await runPreDispatchSteps(ctx, secondary, member, opts, { resumeAttempt });
                if (shortCircuit) return shortCircuit.value;
                // The announcement never claims "resuming the same session" for
                // a fresh fallback: there is no session to resume then, and the
                // line just below says why.
                const resumeTurns = resolveMaxTurns(secondary.maxTurns, bindingsFor(resumeAttempt));
                const continuation = freshFallback ? 'continuing in a FRESH session' : 'resuming the same session';
                if (resumeAttempt === 1 && resumesOnExhaustion) {
                    ctx.log(
                        `${roleLabel} exhausted its turn limit ` +
                        `(max_turns=${resolveMaxTurns(policy.maxTurns, bindingsFor(0))}) -- ${continuation} ` +
                        `with max_turns=${resumeTurns}.`
                    );
                } else if (resumeAttempt === 1) {
                    ctx.log(
                        `${roleLabel}: infrastructure dispatch failure ` +
                        `(${(err.details && err.details.reason) || 'unknown'}) -- the member produced no result ` +
                        `envelope. This is NOT a failure verdict; ${continuation} once to recover ` +
                        'before recording anything.'
                    );
                } else {
                    ctx.log(
                        `${roleLabel} exhausted its turn limit again -- ${continuation} with ` +
                        `max_turns=${resumeTurns} ` +
                        `(attempt ${resumeAttempt}/${retry.resumeAttempts}).`
                    );
                }
                if (freshFallback) {
                    ctx.log(
                        `${roleLabel}: starting a FRESH session with the full role prompt instead of resuming -- ` +
                        (lostSessionId
                            ? `the session to resume was not found on the member (the server reported session_not_found for session '${lostSessionId}').`
                            : 'the failed dispatch reported no session id, so there is no explicit session to resume.')
                    );
                } else {
                    ctx.log(`${roleLabel}: resuming explicit session '${resumeSessionId}'.`);
                }
                resumesIssued += 1;
                try {
                    return await runDispatch(
                        secondary,
                        freshFallback ? opts.prompt : opts.resumePrompt,
                        freshFallback ? opts.label : opts.resumeLabel,
                        undefined,
                        { resumeAttempt, resumeSessionId, freshSession: freshFallback },
                    );
                } catch (resumeErr) {
                    lastResumeErr = resumeErr;
                    const exhaustedAgain = resumeErr instanceof AgentDispatchError
                        && resumeErr.details && resumeErr.details.reason === 'max_turns_exhausted';
                    // The explicit session is gone: fall back to a fresh
                    // full-prompt session, without charging the ladder.
                    const sessionNotFound = resumeErr instanceof AgentDispatchError
                        && resumeErr.details && resumeErr.details.reason === 'session_not_found';
                    if (sessionNotFound && !freshFallback) {
                        lostSessionId = resumeSessionId;
                        resumeSessionId = null;
                        resumeAttempt -= 1;
                        continue;
                    }
                    if (retry.maxTurnsResume && exhaustedAgain) {
                        // A re-exhaustion moves the resume target to the NEW
                        // session's id (none -> a fresh full-prompt session).
                        resumeSessionId = sessionIdOfError(resumeErr);
                        lostSessionId = null;
                        continue;
                    }
                    throw resumeErr;
                }
            }
            // The escalating ladder is spent. A ladder that declares
            // abortAfterSpentResumeLadder has thereby PROVED the task is too
            // large for one streak, so another full attempt at the same size
            // would only reproduce it; the caller is told so instead.
            resumeLadderSpent = retry.abortAfterSpentResumeLadder;
            throw lastResumeErr;
        }
    };

    // A usage-limit re-dispatch after the controller reported the member is
    // usable again (apra-fleet-hzeb.4.2). It mirrors runAttempt's resume path:
    // it runs the resume dispatch's own pre-dispatch steps, then the resume
    // dispatch itself, so a role with a resume ladder continues the SAME member
    // session it hit the limit on (warm context kept) rather than starting a
    // fresh one. Only reached when the failing attempt reported a sessionId and
    // the role actually has a max-turns resume secondary; otherwise the caller
    // re-runs runAttempt fresh. If the server no longer knows that session
    // (session_not_found -- e.g. the member restarted during the wait), the
    // role starts a FRESH session with its FULL prompt instead, and says so:
    // the short resume prompt is meaningless without the old context.
    const redispatchViaUsageLimitResume = async (attemptOpts, sessionId) => {
        const secondary = policy.secondary;
        const shortCircuit = await runPreDispatchSteps(ctx, secondary, member, opts, { resumeAttempt: 1 });
        if (shortCircuit) return shortCircuit.value;
        // Resumes the session the limit hit, by its explicit id.
        try {
            return await runDispatch(secondary, opts.resumePrompt ?? opts.prompt, opts.resumeLabel ?? opts.label, attemptOpts, { resumeAttempt: 1, resumeSessionId: sessionId });
        } catch (resumeErr) {
            const sessionNotFound = resumeErr instanceof AgentDispatchError
                && resumeErr.details && resumeErr.details.reason === 'session_not_found';
            if (!sessionNotFound) throw resumeErr;
            ctx.log(
                `${roleLabel}: the server reported session_not_found for session '${sessionId}' after the usage-limit ` +
                'wait -- starting a FRESH session with the full role prompt instead.'
            );
            return runDispatch(secondary, opts.prompt, opts.label ?? opts.resumeLabel, attemptOpts, { resumeAttempt: 1, freshSession: true });
        }
    };

    // The ONE same-session resume after a refusal whose every refused call
    // maps to no permission grant (retry.unmappableRefusalResume). The
    // refused reply itself is never used: the session is resumed with a
    // notice that names the refused call(s) and says no grant can ever allow
    // them, and only the RESUMED reply can become the result -- through the
    // normal schema and postResult path, exactly like any other attempt. A
    // refusal is reported after the turn ended, so there is no live session
    // to kill, and the secondary's pre-dispatch shortcut is deliberately not
    // run: the doer is told about the refusal even when its beads are closed.
    const redispatchViaUnmappableRefusalResume = async (attemptOpts, { sessionId, actions }) => {
        resumesIssued += 1;
        const notice = unmappableRefusalResumeNotice(actions);
        return runDispatch(
            policy.secondary,
            notice,
            opts.resumeLabel ?? opts.label,
            attemptOpts,
            { resumeAttempt: 1, resumeSessionId: sessionId, refusalNotice: notice },
        );
    };

    let lastErr = null;
    let value;
    let ok = false;
    let degradedValue = null;
    let skipPreDispatchSyncNext = false;
    // Set once an auth self-heal succeeded under retry.authSelfHealShortCircuits:
    // the attempt it grants is the ladder's last, whatever it returns.
    let healRetryIsFinal = false;
    // How many attempts the ladder really made, and how many resume dispatches
    // it issued. Surfaced on the outcome because a caller can legitimately
    // need to know (the doer records whether a streak was retried).
    let attemptsMade = 0;
    let resumesIssued = 0;
    let stepResults = {};
    // Set when an attempt's escalating resume ladder ran out under a policy
    // that treats that as terminal. Reset per attempt.
    let resumeLadderSpent = false;
    // apra-fleet-hzeb.4.2: pending usage-limit re-dispatch mode for the NEXT
    // loop pass. null = normal attempt; 'fresh' = re-run runAttempt after a
    // paused-then-resumed member; 'resume' = continue the SAME session via the
    // resume ladder. A usage-limit re-dispatch does NOT consume a ladder
    // attempt (see the hook below), so it also skips the retry backoff.
    let usageLimitRedispatch = null;
    // The explicit id of the session the usage limit hit (for the resume above).
    let usageLimitSessionId = null;
    // A permission-refusal heal is PROGRESSIVE: each refusal is handed to
    // ctx.onPermissionDenied, which grants what the member is missing (within
    // its composed policy) and reports healed:true only when a new grant
    // landed; the attempt is then re-run without charging the ladder (and
    // without the backoff). The hook owns every stop rule (auto-mode refusal,
    // no progress, per-member and per-ladder caps); this ladder only counts
    // its own heals for the per-ladder cap.
    let permissionHeals = 0;
    let permissionHealRedispatch = false;
    // retry.unmappableRefusalResume: whether this ladder already spent its
    // one same-session resume after an unmappable refusal, and the pending
    // resume ({ sessionId, actions }) for the next loop pass.
    let unmappableResumeSpent = false;
    let unmappableResumeNext = null;
    // Resolves null when the heal succeeded (re-run the attempt), else the
    // MemberPermissionDeniedError that ends the sprint.
    const healPermissionDenial = async (err) => {
        const denial = permissionDeniedOf(err);
        const actions = denial && denial.denials.length
            ? denial.denials.map((d) => (d.target ? `${d.action} "${d.target}"` : d.action))
            : ((denial && denial.actions) || []);
        // Error/log text names each refused call by a one-line, masked
        // summary; `actions` (error details) keeps the full calls.
        const shownActions = denial && denial.denials.length ? denial.denials.map(describeRefusedCall) : actions;
        const actionText = shownActions.length ? shownActions.join(', ') : 'unknown actions';
        const suggested = (denial && denial.suggestedGrants) || [];
        // Every refused call maps to no grant (no per-call suggestedGrants and
        // no dispatch-level ones -- e.g. a chained or backgrounded shell
        // command): no compose_permissions run can ever allow it, so the
        // failure must not send the operator to compose_permissions or to a
        // rerun that would be refused the same way.
        const unmappable = Boolean(denial) && denial.denials.length > 0
            && denial.denials.every((d) => (Array.isArray(d.suggestedGrants) ? d.suggestedGrants : suggested).length === 0);
        const fail = (step, why, heal) => {
            if (unmappable && step !== 'not_healable') {
                return new MemberPermissionDeniedError(
                    `${roleLabel} dispatch on member '${member}' was refused tool calls that no permission grant can allow: ${actionText}. ` +
                    'No grant maps to these calls (for example a chained or backgrounded shell command), so adding permissions to the member cannot fix this. ' +
                    `This is a refused-call failure, not a ${roleLabel} result. ` +
                    'To fix: change the role\'s task or instructions so each such step runs as a separate, plain command.',
                    {
                        member, role: policy.role, actions, suggestedGrants: [], rejectedGrants: [], step,
                        details: { hint: denial ? denial.hint : '', unmappable: true }, cause: err,
                    },
                );
            }
            const composeRole = (heal && heal.composeRole) || 'the role of its sprint roles';
            const rejected = (heal && heal.rejectedGrants) || [];
            const grantFix = rejected.length
                ? ` and grant ${JSON.stringify(rejected)} if that role should have them (they are outside the role policy, so the sprint never auto-grants them)`
                : (suggested.length ? ` (suggested grants: ${JSON.stringify(suggested)})` : '');
            if (step === 'not_healable') {
                return new MemberPermissionDeniedError(
                    `${roleLabel} dispatch on member '${member}' was refused tool calls by its permission mode's safety checks: ${actionText}. ` +
                    `${why} The reply was not complete, so this is not a ${roleLabel} result. ` +
                    'No grant is added for a classifier or deny-rule refusal. To fix: review the refused calls; if the action is really intended, ' +
                    `grant it on member '${member}' by hand (compose_permissions grant) or change the role's task, then rerun the sprint.`,
                    {
                        member, role: policy.role, actions, suggestedGrants: [], rejectedGrants: [], step,
                        details: { hint: denial ? denial.hint : '' }, cause: err,
                    },
                );
            }
            return new MemberPermissionDeniedError(
                `${roleLabel} dispatch on member '${member}' was refused tool calls for lack of a permission grant: ${actionText}. ` +
                `${why} This is a missing-permission failure, not a ${roleLabel} result. ` +
                `To fix: run compose_permissions for member '${member}' with role ${composeRole}${grantFix}, then rerun the sprint.`,
                {
                    member,
                    role: policy.role,
                    actions,
                    suggestedGrants: suggested,
                    rejectedGrants: rejected,
                    step,
                    details: { hint: denial ? denial.hint : '' },
                    cause: err,
                },
            );
        };
        if (typeof ctx.onPermissionDenied !== 'function') {
            return fail('heal', 'No permission heal is wired for this run, so nothing re-composed the member.', null);
        }
        let heal;
        try {
            heal = await ctx.onPermissionDenied({ member, role: policy.role, roleLabel, denial, ladderHeals: permissionHeals });
        } catch (healErr) {
            heal = { healed: false, reason: healErr && healErr.message ? healErr.message : String(healErr) };
        }
        if (!heal || !heal.healed) {
            const step = (heal && heal.step) || 'heal';
            const why = step === 'heal'
                ? `The permission heal failed: ${(heal && heal.reason) || 'no result'}.`
                : `The permission heal can make no further progress: ${(heal && heal.reason) || step}.`;
            return fail(step, why, heal);
        }
        permissionHeals += 1;
        ctx.log(
            `${roleLabel} dispatch: member '${member}' was refused ${actionText}; granted ` +
            `${(heal.grants || []).join(', ') || 'its missing permissions'} -- retrying (heal ${permissionHeals} of this dispatch, not charged to the ladder).`
        );
        return null;
    };

    for (let attempt = 1; attempt <= attempts; attempt++) {
        const skipBackoff = Boolean(usageLimitRedispatch) || permissionHealRedispatch;
        permissionHealRedispatch = false;
        if (!skipBackoff && backoffMs && backoffMs[attempt - 1] > 0) {
            ctx.log(
                `${roleLabel} dispatch: waiting ${backoffMs[attempt - 1] / 1000}s before retry attempt ` +
                `${attempt}/${backoffMs.length}...`
            );
            if (!instantRetryBackoff()) {
                await new Promise((resolve) => setTimeout(resolve, backoffMs[attempt - 1]));
            }
        }
        attemptsMade = attempt;
        resumeLadderSpent = false;
        try {
            // A generic retry resumes onto the streak branch's REMOTE TIP so it
            // builds on already-published work instead of re-implementing the
            // task as a divergent, content-identical duplicate commit that can
            // never fast-forward. Only after a failure that may have committed:
            // an auth/trust failure provably ran nothing, so its retry keeps
            // plain ff-only pre-dispatch sync.
            //
            // This is deliberately BROADER than isNoMutationDispatchFailure
            // (dispatch-failure.mjs): a stall kill or a transport drop is
            // classed no-mutation there (so the post-dispatch push is skipped),
            // yet the member may still have committed or edited files before
            // the channel died. The two are reconciled by making the reset
            // itself non-destructive rather than by re-classifying those
            // failures: syncMemberBefore's resetToRemoteTip mode always pins
            // unpublished commits and uncommitted tracked changes on a local
            // fleet-salvage/ side ref first and refuses to reset if it cannot
            // (salvageBeforeReset in member-sync.mjs). Treating a failure as
            // possibly-mutating here is therefore always safe, and nothing a
            // killed attempt left behind is lost to the retry.
            // Nor after a busy rejection whose holder is a dispatch that
            // outlived its disconnected caller (details.detachedDispatch):
            // nothing ran for this ladder, and that holder is still editing
            // the member's working tree, which a reset would rewrite under it.
            const retryFollowsPossibleMutation = attempt > 1 && lastErr
                && !isNonRetryableDispatchError(lastErr)
                && !(lastErr instanceof AgentDispatchError && lastErr.details && lastErr.details.detachedDispatch);
            const attemptOpts = {
                ...(retry.skipPreDispatchSyncOnNoMutation ? { skipPreDispatchSync: skipPreDispatchSyncNext } : {}),
                ...(retry.resumeOntoRemoteTipOnRetry && retryFollowsPossibleMutation
                    ? { resumeOntoRemoteTip: true }
                    : {}),
                ...(opts.attemptOptions ? opts.attemptOptions({ attempt }) : {}),
            };
            // A usage-limit resume re-dispatch continues the same session via
            // the resume ladder; every other pass (including a 'fresh'
            // usage-limit re-dispatch) is a normal full attempt. Read and clear
            // the mode BEFORE the await so a failing re-dispatch never leaves a
            // stale mode armed for a later attempt -- the hook re-sets it if the
            // re-dispatch hits the limit again.
            const redispatchMode = usageLimitRedispatch;
            usageLimitRedispatch = null;
            const refusalResume = unmappableResumeNext;
            unmappableResumeNext = null;
            if (refusalResume) {
                value = await redispatchViaUnmappableRefusalResume(attemptOpts, refusalResume);
            } else {
                value = redispatchMode === 'resume'
                    ? await redispatchViaUsageLimitResume(attemptOpts, usageLimitSessionId)
                    : await runAttempt(attemptOpts);
            }
            if (opts.afterAttempt) await opts.afterAttempt(value);
            // A postResult step may REJECT the result (the reviewer's
            // contract guard: a CHANGES_NEEDED verdict with nothing for the
            // orchestrator to act on is self-contradictory). Steps run in
            // order and the rejection throws immediately, so a later step
            // never acts on a result the ladder has already judged unusable.
            stepResults = await runPostResultSteps(ctx, policy, value, opts, member);
            ok = true;
            lastErr = null;
            degradedValue = null;
            break;
        } catch (err) {
            lastErr = err;

            // A rejected-but-schema-valid result is NOT a degrade: the
            // dispatch worked, its answer was unusable. Retry the whole
            // attempt inside the same budget -- a nudge cannot fix a verdict
            // that contradicts itself, only a fresh review can -- then hand
            // the caller its own error rather than a fabricated value.
            if (err instanceof LadderResultRejectedError) {
                if (retry.retryOnInvalidResult && attempt < attempts) {
                    ctx.log(
                        `${roleLabel}: result rejected (${err.reason}) -- re-running the dispatch ` +
                        `(attempt ${attempt + 1} of ${attempts}) before treating this as a distinct failure.`
                    );
                    continue;
                }
                throw opts.onResultRejected ? opts.onResultRejected(err.reason) : err;
            }

            // The turn ALREADY RAN and its output is committed on the member's
            // own clone -- only the post-dispatch sync failed, and withGitSync
            // already retried that step on its own. Re-dispatching would spawn
            // a second session for the same phase on top of completed work.
            //
            // This ENDS the ladder but still runs the degrade below, because
            // "the dispatch ran and its writes are local" is itself something
            // a caller may need reported: the regression phase, whose whole job
            // is filing carry-over beads, has to say in its summary that they
            // may not have reached the shared remote. A ladder that fabricates
            // nothing for this class (the planner, the doer) is unaffected --
            // its degrade.classes simply does not list it.
            const completedButSyncFailed =
                (retry.skipRedispatchOnPostDispatchSyncFailure && isPostDispatchSyncFailure(err))
                || resumeLadderSpent;
            if (retry.skipRedispatchOnPostDispatchSyncFailure && isPostDispatchSyncFailure(err)) {
                ctx.log(
                    `${roleLabel} dispatch COMPLETED but its post-dispatch sync failed: ${err.message} Aborting ` +
                    'retries WITHOUT re-dispatching -- the turn already ran and its writes are local; fix the sync ' +
                    'and re-run.'
                );
            }

            // Only a provably no-mutation dispatch failure leaves the workspace
            // unchanged, so only then may the next attempt skip its
            // pre-dispatch sync. Any other error re-arms it.
            if (!completedButSyncFailed && retry.skipPreDispatchSyncOnNoMutation) {
                skipPreDispatchSyncNext = ctx.isNoMutationDispatchFailure(err);
            }

            // An agent permission refusal (reason 'permission_denied': the
            // member CLI refused tool calls for lack of a grant) is a
            // MISSING-PERMISSION failure, for every role -- never a role
            // outcome. It is never degraded (a plan-reviewer's refusal text
            // must not become a CHANGES_NEEDED verdict and charge a planning
            // round), never retried blindly (the same config refuses the same
            // call), and healed progressively: ctx.onPermissionDenied grants
            // the missing permission within the member's composed policy, then
            // the attempt is re-run without charging the ladder; a refusal of
            // a different tool next time is healed the same way. When the hook
            // can make no further progress (auto-mode refusal, refused again
            // after its grant, outside policy, cap reached) or no hook is
            // wired, the sprint ends with MemberPermissionDeniedError naming
            // member, the denied actions and the fix.
            if (!completedButSyncFailed && isPermissionDeniedDispatchError(err)) {
                const healError = await healPermissionDenial(err);
                // Every refused call maps to no grant, so no heal can ever
                // allow it. A ladder with retry.unmappableRefusalResume resumes
                // the refused session ONCE, telling the role which call(s) can
                // never be granted, instead of failing at once. A second such
                // refusal (or none to resume: no session id, no resume
                // secondary) fails with the unmappable remedy text as before.
                if (healError && healError.details && healError.details.unmappable === true
                    && retry.unmappableRefusalResume && !unmappableResumeSpent) {
                    const refusedSessionId = sessionIdOfError(err);
                    const canResume = Boolean(refusedSessionId)
                        && policy.secondary && policy.secondary.kind === 'max-turns-resume';
                    if (canResume) {
                        unmappableResumeSpent = true;
                        unmappableResumeNext = { sessionId: refusedSessionId, actions: healError.actions || [] };
                        ctx.log(
                            `${roleLabel}: unmappable refusal on member '${member}' -- no permission grant can allow ` +
                            `${(healError.actions || []).join(', ') || 'unknown actions'}; its reply is NOT used; resuming session ` +
                            `'${refusedSessionId}' once, naming the refused call(s), so the role can finish with plain commands.`
                        );
                        permissionHealRedispatch = true;
                        attempt -= 1;
                        continue;
                    }
                    ctx.log(
                        `${roleLabel}: cannot resume after the unmappable refusal -- ` +
                        (refusedSessionId ? 'the role has no same-session resume.' : 'the refused dispatch reported no session id.')
                    );
                    // A ladder whose degrade is a fallback-value (a deterministic
                    // fallback the caller already owns) ends through that degrade
                    // rather than ending the sprint: the refused reply is never
                    // used and no value is fabricated here (value stays null; the
                    // caller's validate step maps null to its fallback). Any other
                    // degrade kind keeps failing loudly below.
                    if (policy.degrade.kind === 'fallback-value') {
                        ctx.log(
                            `${roleLabel}: unmappable refusal on member '${member}' -- no permission grant can allow ` +
                            `${(healError.actions || []).join(', ') || 'unknown actions'}; the role cannot be resumed, so ` +
                            'its reply is NOT used and the deterministic fallback value is used instead; the run continues.'
                        );
                        degradedValue = null;
                        break;
                    }
                }
                if (healError) throw healError;
                permissionHealRedispatch = true;
                attempt -= 1;
                continue;
            }

            // Usage-limit pause/resume (apra-fleet-hzeb.4.2). A provider
            // rate/usage limit is neither a failure of this role nor something a
            // retry ladder can out-wait on its own budget -- it needs a real
            // wall-clock wait until the quota window resets. When the policy
            // arms usageLimitPause and the runner wired an onUsageLimit
            // controller, hand the signal to it: it pauses the whole run through
            // the engine's cooperative pause primitive (releasing reservations,
            // showing the resume time on the dashboard), waits, re-probes the
            // member on a bounded backoff, and reports whether the member is
            // usable again. A resumed member RE-DISPATCHES this role WITHOUT
            // consuming one of the ladder's real attempts; an exhausted wait
            // gives up with the controller's typed UsageLimitWaitExhaustedError
            // (registered in abort.mjs's isTypedAbortError, so it routes through
            // finalizeAbort()/an [ABORTED] PR like every other terminal abort).
            //
            // This runs OUTSIDE any withGitSync bracket: the failing dispatch's
            // bracket has fully unwound by the time its error reaches this catch
            // (openSyncBracketCount is back to 0), which is what lets the
            // engine's clean-state pause guard actually engage the pause -- a
            // pause requested mid-bracket would be deferred forever.
            if (!completedButSyncFailed && retry.usageLimitPause
                && isUsageLimitDispatchError(err) && typeof ctx.onUsageLimit === 'function') {
                const failedSessionId = (err.details && err.details.sessionId) || null;
                const outcome = await ctx.onUsageLimit({
                    member,
                    roleLabel,
                    signal: usageLimitOf(err),
                    sessionId: failedSessionId,
                    tier: pricedTier !== undefined ? pricedTier : resolveModelTier(ctx, policy.model, bindings),
                });
                if (outcome && outcome.resumed) {
                    // The member is usable again: re-dispatch this role without
                    // charging a ladder attempt. Prefer resuming the reported
                    // session when the role actually HAS a resume ladder (warm
                    // context kept); otherwise re-dispatch fresh.
                    const canResumeSession = Boolean(failedSessionId) && retry.resumeAttempts > 0
                        && policy.secondary && policy.secondary.kind === 'max-turns-resume';
                    usageLimitRedispatch = canResumeSession ? 'resume' : 'fresh';
                    usageLimitSessionId = canResumeSession ? failedSessionId : null;
                    attempt -= 1;
                    continue;
                }
                // The controller waited/re-probed to its budget and the member
                // is still limited: its typed give-up error is this ladder's
                // last word and propagates straight out (no degrade).
                throw (outcome && outcome.error) || err;
            }

            // A member that cannot receive its stored credentials fails the same
            // way on every attempt, on EVERY ladder (abortOnNonRetryable or not):
            // stop after the first failure and name the remedy. No self-heal.
            if (!completedButSyncFailed && err?.details?.reason === SECRET_DELIVERY_UNAVAILABLE_REASON) {
                ctx.log(`${roleLabel} dispatch failed: member '${member}' cannot receive its stored credentials (${SECRET_DELIVERY_UNAVAILABLE_REASON}); not retrying. Remedy: ${SECRET_DELIVERY_UNAVAILABLE_REMEDY}. Detail: ${err.message}`);
                if (!err.message.includes(SECRET_DELIVERY_UNAVAILABLE_REMEDY)) err.message += ` [${SECRET_DELIVERY_UNAVAILABLE_REMEDY}]`;
                if (retry.rethrowsUnhealedNonRetryable) throw err;
                break;
            }
            // Refused because the target repository's own settings redirect the
            // member's model traffic: every attempt refuses again, on every ladder.
            if (!completedButSyncFailed && err?.details?.reason === PROJECT_REDIRECTS_MODEL_TRAFFIC_REASON) {
                ctx.log(`${roleLabel} dispatch refused on member '${member}' (${PROJECT_REDIRECTS_MODEL_TRAFFIC_REASON}); not retrying. Detail: ${err.message}`);
                if (retry.rethrowsUnhealedNonRetryable) throw err;
                break;
            }
            // Auth/workspace-trust failures are deterministic -- no retry can
            // succeed -- so a ladder that declares abortOnNonRetryable ends
            // rather than burning its remaining attempts on the same wall.
            // Deliberately WITHOUT a degrade: a ladder that aborts here has a
            // credentials/trust problem to fix, not a result to fabricate.
            if (!completedButSyncFailed && retry.abortOnNonRetryable && isNonRetryableDispatchError(err)) {
                // An LLM-auth failure (unlike workspace trust, which self-heal
                // cannot fix) gets one bounded self-heal attempt first.
                if (retry.authSelfHeal && isAuthDispatchError(err) && typeof ctx.onLlmAuthFailure === 'function') {
                    // A heal that did not heal throws LlmAuthSelfHealFailedError
                    // here: no success log, no backoff, no further attempt.
                    if (await healLlmAuthOrThrow(ctx, { member, roleLabel, err })) {
                        ctx.log(`${roleLabel} dispatch: LLM auth self-heal succeeded -- retrying.`);
                        // retry.authSelfHealShortCircuits: the healed retry is
                        // this ladder's LAST word. A role whose dispatch is
                        // the single most expensive in the sprint (final
                        // review) must not fall through to the generic retry
                        // as well -- that fires a SECOND full review and
                        // silently discards the healed verdict, which for a
                        // PASS/FAIL gate can invert the sprint's outcome.
                        healRetryIsFinal = retry.authSelfHealShortCircuits;
                        continue;
                    }
                }
                const authFix = llmAuthFixText(await resolveKindSafe(ctx, member));
                ctx.log(
                    `${roleLabel} dispatch threw a non-retryable error (auth/trust): ${err.message}. Aborting ` +
                    `retries -- fix member '${member}' credentials/trust and re-run (for an LLM auth failure: ${authFix}).`
                );
                // A ladder whose own failure legitimately fails the whole
                // sprint propagates instead of degrading: with the dispatch
                // channel walled off there is no judgement to fabricate.
                if (retry.rethrowsUnhealedNonRetryable) {
                    if (isAuthDispatchError(err) && err && typeof err.message === 'string'
                        && !err.message.includes(LLM_AUTH_HEAL_FAILED_MARKER)) {
                        err.message += ` [${LLM_AUTH_HEAL_FAILED_MARKER} for member '${member}': ${authFix}]`;
                    }
                    throw err;
                }
                break;
            }

            // A ladder that does NOT abort on a non-retryable error still
            // self-heals an unhealed LLM-auth failure, because the SAME member
            // is dispatched again later in the cycle and would otherwise walk
            // into the identical wall. A heal that did NOT heal is terminal
            // here too: the ladder ends (no generic backoff attempt) and degrades.
            if (!completedButSyncFailed && !retry.abortOnNonRetryable && retry.authSelfHeal
                && isAuthDispatchError(err) && typeof ctx.onLlmAuthFailure === 'function') {
                // A degrading ladder never aborts the sprint on a failed heal:
                // the failure is logged loudly, the ladder spends no further
                // attempt, and it degrades exactly as it did before.
                if (!(await healLlmAuthOrThrow(ctx, { member, roleLabel, err, throwOnFail: false }))) {
                    healRetryIsFinal = true;
                }
            }

            // RUN-level control signals are not failures of this role at all,
            // so they keep propagating even through a catch-all that swallows
            // everything else: honouring a cancellation outranks finishing an
            // informational phase, and swallowing a blown spend ceiling would
            // let the run keep spending past a limit the operator set.
            if (policy.degrade.rethrowsRunControlSignals.length > 0) {
                const names = errorClassNames(err);
                if (policy.degrade.rethrowsRunControlSignals.some((name) => names.includes(name))) {
                    ctx.log(`${roleLabel}: run-level ${names[0] || 'control signal'} received -- not retrying this dispatch: ${err.message}`);
                    throw err;
                }
            }

            const errorClass = classifyLadderError(err, policy);
            if (errorClass === 'credential') {
                // Typed infrastructure failure: the sync around the dispatch
                // could not authenticate to the beads remote. No value is
                // synthesized for it (a fabricated verdict would read as a
                // role outcome) and no further attempt is spent (the sync
                // layer's own bounded credential self-heal already ran).
                ctx.log(
                    `${roleLabel}: [${DOLT_CREDENTIAL_FAILURE_CLASS}] INFRASTRUCTURE FAILURE -- the beads sync around this ` +
                    `dispatch failed on VCS CREDENTIALS for member '${member}'. No verdict is synthesized for it and it is ` +
                    `not retried. ${DOLT_CREDENTIAL_REMEDY} Cause: ${err.message}`
                );
                throw err;
            }
            // An unrecognised error class still propagates rather than being
            // degraded silently -- except under a degrade that declares
            // otherwise, and except under 'fatal', whose whole contract is to
            // accumulate and rethrow after the ladder is spent.
            if (errorClass === null && policy.degrade.kind !== 'fatal'
                && policy.degrade.rethrowsUnrecognisedErrors) {
                throw err;
            }
            if (errorClass === 'schema') {
                ctx.log(`${roleLabel}: schema-repair exhausted, degrading (${policy.degrade.kind}): ${err.message}`);
            } else if (errorClass === 'dispatch') {
                ctx.log(`${roleLabel}: agent dispatch failed, degrading (${policy.degrade.kind}): ${err.message}`);
            } else if (errorClass === 'infra') {
                ctx.log(
                    `${roleLabel}: infrastructure dispatch failure persisted -- degrading ` +
                    `(${policy.degrade.kind}), NOT recording a failure verdict: ${err.message}`
                );
            } else if (errorClass === 'sync') {
                ctx.log(
                    `${roleLabel}: the git/beads sync around the dispatch FAILED (${err.name}: ${err.message}) -- ` +
                    `degrading (${policy.degrade.kind}). Anything this phase filed may still be local-only.`
                );
            } else if (errorClass === 'unknown') {
                ctx.log(
                    `${roleLabel}: unexpected error, degrading (${policy.degrade.kind}) -- this phase never aborts ` +
                    `the sprint: ${err && err.stack ? err.stack : err}`
                );
            }
            await runDegradeSteps(ctx, policy, err, errorClass);
            degradedValue = synthesizeDegradedValue(policy, opts, err, errorClass);
            // retry.noRetryReasons: a failure whose structured details.reason
            // is listed ran for its whole budget (a doer's max_total_time), so
            // the same input would only burn that budget again: the ladder
            // ends here and the caller decides what a LATER round changes.
            // DETERMINISTIC_REJECTION_REASONS (early execute_prompt
            // rejections) end every ladder the same way.
            const noRetryReason = (Array.isArray(retry.noRetryReasons) && retry.noRetryReasons.includes(err?.details?.reason))
                || DETERMINISTIC_REJECTION_REASONS.includes(err?.details?.reason)
                ? err.details.reason : null;
            const isLastAttempt = attempt === attempts || healRetryIsFinal || completedButSyncFailed || noRetryReason !== null;
            ctx.log(
                `${roleLabel} dispatch threw: ${err.message}.` +
                (noRetryReason !== null ? ` Not retrying within this round (reason '${noRetryReason}': the same input would only repeat it).`
                    : isLastAttempt ? ' Retries exhausted.' : ` Retrying (attempt ${attempt + 1} of ${attempts}).`)
            );
            if (healRetryIsFinal || completedButSyncFailed || noRetryReason !== null) break;
        }
    }

    if (!ok) {
        // The one FATAL degrade in the table: there is no sprint without a
        // plan, so an exhausted planner ladder rethrows rather than
        // synthesizing one.
        if (policy.degrade.kind === 'fatal' && lastErr) throw lastErr;
        return {
            ok: false,
            value: degradedValue,
            error: lastErr,
            degraded: true,
            // An 'inconclusive' degrade whose terminal failure really was an
            // envelope-less infra fault reports WHY there is no verdict, so
            // the caller records "no evidence" instead of "the tests failed".
            // Driven by degrade.kind: any other kind reports null here, which
            // is what makes the INCONCLUSIVE variance policy data rather than
            // a branch the integ caller happens to take.
            inconclusive: inconclusiveOf(policy, lastErr),
            attempts: attemptsMade,
            resumesIssued,
            stepResults: {},
            validation: opts.validate ? opts.validate(degradedValue).result : null,
        };
    }

    // --- semantic-repair re-ask -------------------------------------------
    // ONE bounded attempt layered on top of agent()'s own schema-repair loop:
    // a candidate can be schema-valid yet semantically invalid, and dropping
    // it straight to the caller's deterministic fallback silently discards
    // real intent. Re-ask once with the exact validation failure; only then
    // let the caller fall back. Guarded, never looped.
    let validation = null;
    if (opts.validate) {
        let verdictOfCandidate = opts.validate(value);
        if (!verdictOfCandidate.ok && retry.semanticRepairReAsks > 0 && value) {
            ctx.log(
                `${roleLabel}: candidate rejected (${verdictOfCandidate.reason}) -- re-asking once with the ` +
                'validation failure before falling back.'
            );
            try {
                value = await runDispatch(policy.secondary, opts.repairPrompt(verdictOfCandidate.reason), opts.repairLabel);
                verdictOfCandidate = opts.validate(value);
            } catch (repairErr) {
                if (classifyLadderError(repairErr, policy) === null) throw repairErr;
                ctx.log(`${roleLabel} (semantic repair): dispatch failed (${repairErr.message}) -- falling back.`);
            }
        }
        validation = verdictOfCandidate.result;
    }

    if (decisionDeliveryScope !== undefined && typeof ctx.onDecisionsDelivered === 'function') {
        ctx.onDecisionsDelivered(roleName, { beadIds: decisionDeliveryScope });
    }
    return {
        ok: true,
        value,
        error: null,
        degraded: false,
        inconclusive: null,
        attempts: attemptsMade,
        resumesIssued,
        stepResults,
        validation,
    };
}

/**
 * The "there is no verdict, and here is why" record an 'inconclusive' degrade
 * returns, or null for every other degrade kind (and for an inconclusive
 * ladder whose terminal failure was NOT an infra fault -- that one really did
 * fail, and says so).
 */
function inconclusiveOf(policy, lastErr) {
    if (policy.degrade.kind !== 'inconclusive' || !lastErr) return null;
    const errorClass = classifyLadderError(lastErr, policy);
    const classes = policy.degrade.inconclusiveClasses ?? ['infra'];
    if (!classes.includes(errorClass)) return null;
    const record = {
        class: errorClass,
        reason: (lastErr.details && lastErr.details.reason) ?? (errorClass === 'schema' ? 'schema_repair_exhausted' : 'unknown'),
        message: lastErr.message,
    };
    // The raw non-compliant payload (agent()'s details.text) is kept,
    // bounded, so a repair exhaustion can be diagnosed afterwards.
    if (errorClass === 'schema' && typeof lastErr.details?.text === 'string') {
        // The agent's own reply, logged for diagnosis: credentials masked
        // (the engine's command/token redaction, URL userinfo) like every
        // other agent text the engine logs.
        const text = lastErr.details.text;
        const cut = text.length > INCONCLUSIVE_CANDIDATE_MAX_CHARS ? text.slice(0, INCONCLUSIVE_CANDIDATE_MAX_CHARS) : text;
        const safe = redactCommandSecrets(redactUrlUserinfo(cut));
        record.candidate = text.length > INCONCLUSIVE_CANDIDATE_MAX_CHARS
            ? `${safe}...[truncated, ${text.length} chars total]`
            : safe;
    }
    return record;
}

const INCONCLUSIVE_CANDIDATE_MAX_CHARS = 8000;

/**
 * The `preDispatch` steps role-policies.mjs records for a dispatch. Only one
 * lands on the planning side today: 'kill-stale-session', the kill every
 * max_turns resume performs before resuming a session that may still be
 * alive. The remaining PRE_DISPATCH_STEPS belong to execution-side ladders
 * and arrive with their own migration; a step with no engine handler and no
 * ctx.steps hook throws rather than being silently skipped.
 */
async function runPreDispatchSteps(ctx, dispatch, member, opts = {}, extra = {}, placement = 'before-bracket') {
    const wantsInBracket = placement === 'in-bracket';
    for (const step of dispatch.preDispatch) {
        if (PRE_DISPATCH_STEPS_IN_BRACKET.includes(step) !== wantsInBracket) continue;
        if (step === 'kill-stale-session') {
            await ctx.memberSessionGuard.killIfAlive(member);
            continue;
        }
        const hook = ctx.steps && ctx.steps[step];
        if (typeof hook !== 'function') {
            throw new Error(`dispatch-role: policy names preDispatch step '${step}', which ctx.steps does not supply.`);
        }
        // A step is handed the dispatch's own PROMPT as well as its member,
        // because some pre-dispatch invariants are properties of the prompt
        // ('sprint-self-id-in-prompt': the deploy runbook's active-sprints
        // gate self-blocks unless the prompt states the sprint's OWN
        // reservation id, so the step verifies that rather than trusting it).
        const result = await hook({ phase: 'preDispatch', member, dispatch, opts, ...extra });
        // A step may report the work already DONE, in which case the dispatch
        // it precedes is skipped entirely and its value stands in.
        if (result && result.shortCircuit === true) return result;
    }
    return null;
}

/**
 * The `postResult` steps role-policies.mjs records. 'invalidate-beads-cache'
 * is the one every beads-mutating planning ladder carries: a dispatch that
 * mutated beads on its OWN clone is invisible to the orchestrator's cache
 * until it is dropped. 'select-streaks-validate' IS opts.validate, performed
 * by the semantic-repair path above, so it is a no-op here.
 */
async function runPostResultSteps(ctx, policy, value, opts = {}, member = null) {
    const results = {};
    for (const step of policy.postResult) {
        if (step === 'select-streaks-validate') continue;
        if (step === 'invalidate-beads-cache') {
            ctx.invalidateAllBeadsCache();
            continue;
        }
        const hook = ctx.steps && ctx.steps[step];
        if (typeof hook !== 'function') {
            throw new Error(`dispatch-role: policy names postResult step '${step}', which ctx.steps does not supply.`);
        }
        // The RESULT is handed to the step: every remaining post-result step
        // is about what the dispatch actually returned ('kb-apply' applies the
        // report's KB work, 'verify-streak-closed' checks the closes it
        // claims), so a step that could not see the value could not do its job.
        const outcome = await hook({ phase: 'postResult', policy, value, opts, member });
        // A step that REJECTS the result ends the attempt then and there:
        // later steps must not act on a value the ladder has judged unusable,
        // and retry.retryOnInvalidResult decides whether the ladder spends
        // another attempt on it or hands the caller its own error.
        if (outcome && outcome.rejected === true) {
            throw new LadderResultRejectedError(outcome.reason);
        }
        // A step that COMPUTES something the caller needs (the doer's
        // 'verify-streak-closed' returns which of the streak's beads are
        // really still open) hands it back on the outcome's `stepResults`,
        // rather than the caller re-doing the work the policy just did.
        results[step] = outcome;
    }
    return results;
}
