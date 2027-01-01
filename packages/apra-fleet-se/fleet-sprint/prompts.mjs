// The seven dispatch prompt builders for fleet-sprint's Plan/Develop/Review/
// Finalize phases (apra-fleet-3swo.3.4). Moved verbatim out of runner.js --
// runner.js re-exports the five builders it previously exported
// (buildPlannerPrompt, buildDoerPrompt, buildReviewerPrompt,
// buildFinalVerdictPrompt, buildHarvesterPrompt) and imports the other two
// (buildPlanReviewerPrompt, buildStreakAssignmentPrompt, previously
// module-private) for its own in-runner call sites, so behaviour is
// unchanged either way. This is a move-only extraction: every prompt string
// is byte-identical to the pre-move code.
//
// buildRejectedNewTaskResurfaceLines, kbKnowledgeBlock and kbPromotionBlock
// stay in runner.js (out of this bead's scope) and are imported back here;
// the resulting runner.js <-> prompts.mjs cycle is safe because every use is
// inside a function body, never at module-evaluation time.
import { wrapUntrustedBlock, MERGE_RECOMMENDATIONS } from './contracts.mjs';
import { formatStalenessBlock } from './parent-notes-staleness.mjs';
import { LIVE_EVIDENCE_LABEL } from './beads-scope.mjs';
import { formatPlannerReworkClause, formatPlanReviewerReworkClause } from './decision-binding.mjs';
import { kbHarvestReviewBlock } from './kb.mjs';
import { buildRejectedNewTaskResurfaceLines, kbKnowledgeBlock, kbPromotionBlock, kbDemotionBlock } from './runner.js';

/**
 * Deterministic hard cap on the code-reviewer findings text threaded into a
 * scoped in-cycle replan planner prompt (apra-fleet-i4ku): the findings come
 * from a reviewer's free-text verdict.notes, which is not size-bounded at
 * its source, so a named constant -- not prompt-only guidance the model can
 * ignore -- caps the prompt. Mirrors the PR_DESCRIPTION_MAX_LENGTH pattern in
 * vcs-module.mjs: a single exported constant, deterministic truncation to
 * exactly its first N characters, plus a visible marker (boundReplanFindings
 * below) so a truncation is never silent.
 * @type {number}
 */
export const REPLAN_FINDINGS_MAX_LENGTH = 4000;

/**
 * Bounds `text` to REPLAN_FINDINGS_MAX_LENGTH characters, appending a
 * visible truncation marker naming the original length and the cap when
 * truncation occurs. Returns `text` unchanged when already within the cap.
 * @param {string} text
 * @returns {string}
 */
function boundReplanFindings(text) {
    if (text.length <= REPLAN_FINDINGS_MAX_LENGTH) return text;
    const originalLength = text.length;
    return `${text.slice(0, REPLAN_FINDINGS_MAX_LENGTH)}\n\n` +
        `[TRUNCATED: original length ${originalLength} characters, cap ${REPLAN_FINDINGS_MAX_LENGTH} characters]`;
}

// ---------------------------------------------------------------------------
// Premium cap (tier-policy.mjs premiumCapPct, enforced by tier-cap.mjs).
// A null/undefined cap (the quality preset) renders NOTHING, so a quality run's
// planner and plan-reviewer prompts carry no cap text at all.
// ---------------------------------------------------------------------------

function isCapPct(v) {
    return Number.isInteger(v) && v >= 0 && v <= 100;
}

/**
 * The cap line for the planner / plan-reviewer prompt, or null when no cap.
 * @param {number|null|undefined} premiumCapPct
 * @param {'planner'|'plan-reviewer'} role
 * @returns {string|null}
 */
export function premiumCapLine(premiumCapPct, role) {
    if (!isCapPct(premiumCapPct)) return null;
    const rule =
        `PREMIUM CAP -- this sprint's tier policy allows at most ${premiumCapPct}% of the counted task beads ` +
        '(rounded up; escalated beads and [test] beads riding an implementation lane are not counted) to ' +
        'carry model tier premium.';
    if (role === 'plan-reviewer') {
        return `${rule} Count the premium task beads in scope; when they exceed the cap, return CHANGES_NEEDED ` +
            'naming the premium beads that do not need the premium tier. The engine also checks the share ' +
            'after approval and asks for a re-plan when it is exceeded.';
    }
    return `${rule} Mark a task premium only when it genuinely needs it; prefer standard. The engine checks the ` +
        'share after plan approval and asks for a re-plan when it is exceeded.';
}

function validCapReplan(r) {
    return r && typeof r === 'object' && Array.isArray(r.premiumIds) && r.premiumIds.length > 0
        && isCapPct(r.capPct) && Number.isInteger(r.mustMove) && r.mustMove > 0;
}

/**
 * The planner clause of a premium-cap scoped replan, or null.
 * @param {{ premiumIds: string[], mustMove: number, capPct: number, allowed: number, total: number }|null} r
 * @returns {string|null}
 */
export function premiumCapReplanClause(r) {
    if (!validCapReplan(r)) return null;
    return 'PREMIUM-CAP REPLAN -- this is a NARROW, targeted re-planning pass, not a full sprint plan. ' +
        `This sprint's tier policy caps premium-tier task beads at ${r.capPct}% of the counted task beads, rounded ` +
        `up: at most ${r.allowed} of ${r.total}. The approved plan marks ${r.premiumIds.length} task bead(s) premium: ` +
        `${r.premiumIds.join(', ')}. Move at least ${r.mustMove} of them to a lower tier: for each bead you lower, ` +
        'update its model metadata in place (`bd update <id> --set-metadata model=standard`). Keep premium only ' +
        'where the work genuinely needs it. A bead that is premium only because it is too large may instead be ' +
        'decomposed into smaller standard-tier task children with clear acceptance criteria. Do NOT touch any bead ' +
        'outside this set, do NOT close or delete beads, and do NOT add scope beyond the original sprint goal.';
}

/**
 * The plan-reviewer clause of a premium-cap scoped replan, or null.
 * @param {{ premiumIds: string[], mustMove: number, capPct: number }|null} r
 * @returns {string|null}
 */
export function premiumCapReplanReviewClause(r) {
    if (!validCapReplan(r)) return null;
    return 'PREMIUM-CAP REPLAN REVIEW -- this pass follows a NARROW re-plan of premium-tier bead(s) ' +
        `${r.premiumIds.join(', ')}, asked to move at least ${r.mustMove} of them to a lower tier so the plan fits ` +
        `its ${r.capPct}% premium cap. Approve when every bead that stayed premium genuinely needs that tier and ` +
        'every lowered or decomposed bead is still well-formed; do not withhold approval over unrelated parts of ' +
        'the DAG, and do not demand new scope.';
}

/**
 * The repository's standing requirements file: a well-known name at the repo
 * root, the same convention as deploy.md and the test playbooks. Its sections
 * fill the "Project requirements" step of the planner, plan-reviewer, doer and
 * reviewer role contracts (apra-pm/agents/*.md). The project owns the content;
 * the role contracts own how it is used, so the output contracts never change.
 */
export const PROJECT_REQUIREMENTS_FILE = 'requirements.md';

/**
 * The dispatch line that tells a judging or implementing role where to read
 * the project requirements: from the BASE branch, so a sprint can never change
 * the requirements it is judged against. Only the dispatch knows the base
 * branch, which is why this lives in the prompt and not in the role file.
 * Null when no base branch is known.
 * @param {string|undefined} baseBranch
 * @returns {string|null}
 */
export function projectRequirementsLine(baseBranch) {
    if (typeof baseBranch !== 'string' || baseBranch.length === 0) return null;
    // Single-quoted concatenation, not a template literal: the code spans are
    // prompt prose, and escaped backticks inside a template literal are the
    // construct shell-command-guard.mjs flags.
    return 'Project requirements: this repository may keep standing requirements in `' +
        PROJECT_REQUIREMENTS_FILE + '` at its root. Read it from the BASE branch with `git show origin/' +
        baseBranch + ':' + PROJECT_REQUIREMENTS_FILE + '` (if that ref is missing, run `git fetch origin ' +
        baseBranch + '` first). If the file does not exist on the base branch, there are no project ' +
        'requirements: carry on. Never use a copy from the sprint branch. Apply its sections exactly as the ' +
        '"Project requirements" step of your agent contract says: they add criteria to your work, they never ' +
        'change your output format.';
}

/**
 * The sprint's own requirements file (the `requirementsFile` launch argument),
 * for a role that JUDGES the plan or the result against it. The planner gets
 * the same text through buildPlannerPrompt; before this, no other role saw it.
 * @param {string|undefined} requirementsFile
 * @param {string|null|undefined} requirementsContent
 * @param {string} howToUse  role-specific instruction
 * @returns {string[]}
 */
function sprintRequirementsLines(requirementsFile, requirementsContent, howToUse) {
    if (!requirementsFile) return [];
    if (!requirementsContent) {
        return [`Note: this sprint was launched with a requirements file ('${requirementsFile}') that could not be read; judge without it.`];
    }
    return [
        `Sprint requirements: this sprint was launched with the requirements file '${requirementsFile}' ` +
        'below, the same text the planner decomposed. ' + howToUse,
        wrapUntrustedBlock('sprint.requirements', requirementsContent),
    ];
}

/**
 * @param {{
 *   isDeltaCycle: boolean,
 *   targetIssues: string[],
 *   goal: string,
 *   requirementsFile: string|undefined,
 *   requirementsContent: string|null,
 *   baseBranch?: string,
 *   feedback: string|null,
 *   replanScope?: string[]|null,
 *   replanFindings?: string|null,
 *   rejectedNewTasksToResubmit?: Array<{title: string, description: string, reason: string, cycle: number|string}>,
 *   verifyExcluded?: string[],
 *   stalenessNotes?: string[],
 *   premiumCapPct?: number|null,
 *   premiumCapReplan?: { premiumIds: string[], mustMove: number, capPct: number, allowed: number, total: number }|null,
 * }} opts
 * @returns {string}
 */
export function buildPlannerPrompt({ isDeltaCycle, targetIssues, goal, requirementsFile, requirementsContent, baseBranch, feedback, replanScope = null, replanFindings = null, rejectedNewTasksToResubmit = [], verifyExcluded = [], stalenessNotes = [], premiumCapPct = null, premiumCapReplan = null, decisionRework = [] }) {
    const lines = [];

    // Premium-cap scoped replan (tier-cap.mjs): the engine's premium-cap gate
    // found the approved plan over its tier policy's premium cap. Replaces the
    // defective-criteria framing below -- these beads are not defective, they
    // are over-tiered.
    const capReplan = premiumCapReplanClause(premiumCapReplan);
    if (capReplan) {
        lines.push(capReplan);
        replanScope = null;
    }

    // SCOPED in-cycle replan clause: present ONLY when a reviewer flagged
    // beads whose acceptance criteria are themselves defective, and absent
    // from every ordinary full-plan/re-plan dispatch. It narrows the planner to
    // amending just those beads' criteria/decomposition.
    const hasReplanScope = Array.isArray(replanScope) && replanScope.length > 0;
    // The findings that TRIGGERED this scoped replan (the code reviewer's
    // verdict.notes for the flagged bead(s), threaded via replan.mjs from
    // perBeadFeedback). Distinct from `feedback` below, which carries
    // plan-reviewer verdicts from a PRIOR planning round -- these are
    // code-reviewer findings from the develop/review loop, so they get their
    // own heading and source label rather than reusing that block. Absent
    // (typeof !== 'string', or blank after trim) in the genuinely
    // findings-free case: no instruction to read them, and no empty block.
    const hasReplanFindings = hasReplanScope && typeof replanFindings === 'string' && replanFindings.trim().length > 0;
    if (hasReplanScope) {
        lines.push(
            'SCOPED IN-CYCLE REPLAN -- this is a NARROW, targeted re-planning pass, not a full ' +
            'sprint plan. A reviewer flagged the following already-created bead(s) as having ' +
            'DEFECTIVE ACCEPTANCE CRITERIA that cannot be satisfied by re-development as written: ' +
            `${replanScope.join(', ')}. Re-scope ONLY these bead(s): read each one\'s current ` +
            'description' + (hasReplanFindings ? ' and the code reviewer findings below' : '') +
            ', then correct its acceptance criteria in ' +
            'place (via `bd update`), or -- if it is genuinely too large -- decompose it into ' +
            'task-type children with clear acceptance criteria and model metadata. Do NOT touch, ' +
            'reword, re-decompose, close, or create any bead OUTSIDE this flagged set, and do NOT ' +
            'add scope beyond the original sprint goal. Keep the goalposts fixed: you are fixing a ' +
            'defect in these specific beads, not re-planning the sprint.'
        );
        if (hasReplanFindings) {
            lines.push(
                'Findings from the code reviewer that reopened the flagged bead(s) above and ' +
                'triggered this scoped re-plan -- address every point raised:'
            );
            lines.push(wrapUntrustedBlock('code-reviewer.findings', boundReplanFindings(replanFindings)));
        }
    }

    if (isDeltaCycle) {
        lines.push(
            'This is a RE-PLANNING pass: a prior planning pass for this sprint was already ' +
            'approved and at least one develop/review cycle has since run. Per the ' +
            '"Re-planning behaviour" section of your agent contract: address GAPS ONLY. ' +
            'Do NOT re-plan or recreate issues that are already closed. Do NOT add scope ' +
            'beyond the original sprint goals and any open bugs/enhancements already in beads. ' +
            // Mirrors buildPlanReviewerPrompt's matching guard.
            'A feature whose children are ALL closed is pending feature-closure ' +
            '(the integration-test phase closes verified features): leave it exactly as it ' +
            'is -- do not decompose it again and do not create tasks duplicating its closed ' +
            'children, even if review feedback appears to ask for decomposition of such a ' +
            'feature (verify with bd list --parent <feature> --all first).'
        );
        // The pending-closure rule needs a REGRESSION exception for bugs, or a
        // regressed bug becomes unreachable by every role: the planner refuses
        // to re-decompose it, doers refuse non-task beads, and the integ runner
        // may only verify-and-close.
        lines.push(
            'REGRESSION EXCEPTION -- the leave-it-alone rule above does NOT apply to a ' +
            'regressed bug. An OPEN bug-type bead whose task children are all closed but ' +
            'whose own notes record the defect still reproducing AFTER those children ' +
            'closed (e.g. fresh evidence from a later integration-test run: "recurred", ' +
            '"still reproduces", "fix did not hold") is a REGRESSION, not pending-closure ' +
            'housekeeping. For each such bug: read its latest evidence with bd show, then ' +
            'create NEW task children under it (a fix task targeting the residual ' +
            'mechanism the fresh evidence names -- not a duplicate of the closed fix -- ' +
            'plus a [test] task pinning it), with acceptance criteria and model metadata ' +
            'as for any task. Leave the bug bead itself open as the parent.'
        );
    } else {
        lines.push('Analyze the sprint scope below and build a features+tasks DAG in beads, per your agent contract.');
    }

    lines.push(`Sprint root issue id(s) (--parent scope for this sprint): ${targetIssues.join(', ')}.`);

    // apra-fleet-fsxg: tooling-computed parent-NOTES staleness signal, injected
    // prominently near the top so a flagged bead is the first thing the planner
    // reconciles. Advisory only -- absent (the common case) leaves the prompt
    // unchanged; present, it names specific beads whose NOTES post-date their
    // decomposition, which the companion role-prompt guidance then tells the
    // planner to treat as authoritative over any stale child.
    const plannerStalenessBlock = formatStalenessBlock(stalenessNotes);
    if (plannerStalenessBlock) {
        lines.push(plannerStalenessBlock);
    }

    // apra-fleet-jfo: authoritative, data-driven verify-route exclusion. This
    // supersedes the generic "pending feature-closure" prose above with an
    // exact id list from classifyVerifySet(), on EVERY cycle (not just delta
    // re-planning passes) and for any issue_type, not just features/bugs.
    if (Array.isArray(verifyExcluded) && verifyExcluded.length > 0) {
        lines.push(
            `VERIFY-ROUTE EXCLUSION -- these bead(s) are implementation-complete (every child ` +
            `closed, or a childless bead labelled ${LIVE_EVIDENCE_LABEL} that only needs live ` +
            `evidence) and are routed to integration-test verification this cycle, not planning: ` +
            `${verifyExcluded.join(', ')}. Do NOT create tasks for them, do NOT re-decompose them, ` +
            `do NOT treat them as unplanned or unaddressed work, and do NOT let plan-review gates ` +
            `bind over them -- they are out of scope for this planning pass entirely. Only the ` +
            `integration-test phase may close them (or reopen work under them if verification finds ` +
            `a real gap).`
        );
    }
    // Operator decisions answered on verify-routed beads (decision-binding.mjs):
    // those beads were lifted out of the exclusion above so the rework an
    // answer requires can be planned. Absent when there is none.
    const reworkClause = formatPlannerReworkClause(decisionRework);
    if (reworkClause) lines.push(reworkClause);
    lines.push(`Goal priority for this sprint: ${goal}.`);
    lines.push(
        // Mirrors buildPlanReviewerPrompt's matching criterion. Doers may only
        // claim issue_type=task, so a bug left as a childless leaf would be
        // assigned directly and skipped every round.
        'Doers can only claim issue_type=task beads. Any OPEN bug-type bead in scope ' +
        'that has no task-type children yet must be decomposed during planning into ' +
        'one or more task-type children (with acceptance criteria and model metadata, ' +
        'including a [test] task where the fix is testable) -- the bug bead itself is ' +
        'never dispatched directly and stays open as the parent until its children ' +
        'are done and verified.'
    );
    // Only the affirmative instruction belongs here: '-tier'-suffixed
    // spellings are normalized deterministically in code (normalizeTierToken),
    // so the prompt does not need to warn against them.
    lines.push(
        'For every task: set clear acceptance criteria in its description, and set its ' +
        'model tier as beads metadata at creation time via ' +
        '`bd create ... --metadata \'{"model": "<tier>"}\'` (tier: cheap, standard, or ' +
        'premium) -- this is the ONLY location the model tier is recorded: do not ' +
        'additionally record it via bd\'s freeform notes field or a METADATA-section ' +
        'comment, per planner.md Step 3.'
    );

    const plannerCapLine = premiumCapLine(premiumCapPct, 'planner');
    if (plannerCapLine) lines.push(plannerCapLine);

    if (requirementsFile && requirementsContent) {
        lines.push(`Requirements file (${requirementsFile}) content, for reference:`);
        lines.push(requirementsContent);
    } else if (requirementsFile && !requirementsContent) {
        lines.push(`Note: a requirementsFile ('${requirementsFile}') was configured for this sprint but could not be read; proceed without it.`);
    }

    const plannerProjectRequirements = projectRequirementsLine(baseBranch);
    if (plannerProjectRequirements) lines.push(plannerProjectRequirements);

    // Reviewer-proposed newTasks rejected by validateNewTask() in an earlier
    // cycle resurface here, in the next planning dispatch, rather than
    // dead-ending in root-bead notes (which are still written, for
    // auditability).
    const resurfaceLines = buildRejectedNewTaskResurfaceLines(rejectedNewTasksToResubmit);
    if (resurfaceLines.length > 0) {
        lines.push(resurfaceLines.join('\n\n'));
    }

    if (feedback) {
        lines.push('Feedback from the previous plan-review round -- address every point raised:');
        lines.push(wrapUntrustedBlock('plan-reviewer.notes', feedback));
    }

    return lines.join('\n\n');
}

// ---------------------------------------------------------------------------
//
// Builds the self-contained plan-reviewer dispatch prompt. The vendored
// agents/plan-reviewer.md requires one dispatch input, the sprint root/scope
// to review (its schema declares `required: ["scope"]`, and an unscoped
// dispatch must return verdict CHANGES_NEEDED), plus an OPTIONAL second input:
// prior-round verdicts for the current review cycle, supplied on round N>1 of
// the planner<->plan-reviewer loop so the no-goalpost-moving rule has
// something to bind against. The plan-reviewer has no memory of this
// conversation (dispatches default to `resume: false`), so the sprint root
// issue id(s) and goal priority defining the subtree under review are spelled
// out here; everything else (the DAG, task metadata) it reads from beads.
/**
 * @param {{
 *   targetIssues: string[],
 *   goal: string,
 *   priorRoundVerdicts?: Array<{ round: number, verdict: string, notes: string|null }>,
 *   replanScope?: string[]|null,
 *   stalenessNotes?: string[],
 *   decisionSetAside?: Array<{ id: string, decisionBeadId?: string|null, kind?: string }>,
 *   premiumCapPct?: number|null,
 *   premiumCapReplan?: { premiumIds: string[], mustMove: number, capPct: number }|null,
 *   baseBranch?: string,
 *   requirementsFile?: string,
 *   requirementsContent?: string|null,
 * }} opts
 * @returns {string}
 */
export function buildPlanReviewerPrompt({ targetIssues, goal, priorRoundVerdicts = [], replanScope = null, verifyExcluded = [], stalenessNotes = [], decisionSetAside = [], premiumCapPct = null, premiumCapReplan = null, decisionRework = [], baseBranch, requirementsFile, requirementsContent }) {
    const capReplanReview = premiumCapReplanReviewClause(premiumCapReplan);
    if (capReplanReview) replanScope = null;
    const hasReplanScope = Array.isArray(replanScope) && replanScope.length > 0;
    const lines = [
        'Review the beads DAG created by the planner for this sprint, per your agent contract.',
        `Sprint root / scope to review (the open beads subtree this review pass covers): ` +
        `sprint root issue id(s) ${targetIssues.join(', ')}, goal priority ${goal}. ` +
        'Review only the features and tasks under this scope.',
    ];

    // The planner decomposed the sprint requirements; the plan-reviewer checks
    // the plan covers them (a `coverage` finding), and applies the project
    // requirements per its contract's "Project requirements" step.
    lines.push(...sprintRequirementsLines(
        requirementsFile,
        requirementsContent,
        'Check coverage: every requirement in it that falls within this review\'s scope must be met by the ' +
        'acceptance criteria of at least one bead in the plan. An in-scope requirement that no bead covers is a ' +
        'reason for CHANGES_NEEDED, reported as a `coverage` finding that names the requirement.'
    ));
    const reviewerProjectRequirements = projectRequirementsLine(baseBranch);
    if (reviewerProjectRequirements) lines.push(reviewerProjectRequirements);

    // apra-fleet-fsxg: same tooling-computed parent-NOTES staleness signal the
    // planner receives, surfaced here so the plan-reviewer independently knows
    // which bead(s) had NOTES updated after their decomposition and can check
    // the existing children against those later corrections. Advisory only.
    const reviewerStalenessBlock = formatStalenessBlock(stalenessNotes);
    if (reviewerStalenessBlock) {
        lines.push(reviewerStalenessBlock);
    }

    // apra-fleet-jfo: same authoritative, data-driven verify-route exclusion
    // as buildPlannerPrompt -- the plan-reviewer must not fail the plan for
    // "not decomposing" or "not covering" a bead that is routed to
    // integration-test verification, not planning.
    if (Array.isArray(verifyExcluded) && verifyExcluded.length > 0) {
        lines.push(
            `VERIFY-ROUTE EXCLUSION -- these bead(s) are implementation-complete (every child ` +
            `closed, or a childless bead labelled ${LIVE_EVIDENCE_LABEL} that only needs live ` +
            `evidence) and routed to integration-test verification this cycle: ${verifyExcluded.join(', ')}. ` +
            `Do not withhold approval on the grounds that they are undecomposed, uncovered, or ` +
            `missing model metadata -- they are out of scope for this plan review entirely.`
        );
    }

    // Beads this run holds aside for a pending operator decision (a doer,
    // reviewer or planner NEEDS-DECISION, ./decisions.mjs). Absent when none is
    // pending, so an ordinary plan-review prompt is unchanged. The engine also
    // treats a CHANGES_NEEDED whose findings name only these beads as
    // non-blocking (phases/plan.mjs), so this clause and the gate agree.
    if (Array.isArray(decisionSetAside) && decisionSetAside.length > 0) {
        const held = decisionSetAside.map((d) => (d.decisionBeadId ? `${d.id} (decision bead ${d.decisionBeadId})` : d.id));
        lines.push(
            `SET ASIDE FOR AN OPERATOR DECISION -- these bead(s) are held aside for the rest of this ` +
            `run until an operator answers a pending decision: ${held.join(', ')}. They are ` +
            `NON-BLOCKING: do not withhold approval over them and do not reject the plan for the ` +
            `finding that raised the decision again -- the operator's answer, not another plan ` +
            `round, settles it. Mention them as non-blocking notes only.`
        );
    }

    const reviewerReworkClause = formatPlanReviewerReworkClause(decisionRework);
    if (reviewerReworkClause) lines.push(reviewerReworkClause);

    if (capReplanReview) lines.push(capReplanReview);
    const reviewerCapLine = premiumCapLine(premiumCapPct, 'plan-reviewer');
    if (reviewerCapLine) lines.push(reviewerCapLine);

    // Present only on a scoped in-cycle replan; an ordinary plan-review
    // dispatch carries no such clause.
    if (hasReplanScope) {
        lines.push(
            'SCOPED IN-CYCLE REPLAN REVIEW -- this pass follows a NARROW, targeted re-plan of ' +
            `specifically flagged bead(s) ${replanScope.join(', ')} whose acceptance criteria a ` +
            'reviewer judged defective. Focus your verdict on whether the planner has now given ' +
            'those bead(s) clear, satisfiable acceptance criteria (and decomposed them into ' +
            'task-type children if they were too large). Approve if the flagged bead(s) are now ' +
            'well-formed; do not withhold approval over unrelated, previously-accepted parts of ' +
            'the DAG, and do not demand new scope beyond fixing the flagged defect.'
        );
    }

    lines.push(
        'IMPORTANT -- pending-closure features: before flagging any feature as ' +
        'undecomposed (no child tasks / no [test] task) or as missing model metadata, ' +
        'check its CLOSED children too (bd list --parent <feature> --all). A feature ' +
        'whose children are all closed is PENDING FEATURE-CLOSURE housekeeping (the ' +
        'integration-test phase closes verified features) -- it is NOT undecomposed, ' +
        'must NOT fail coverage/decomposition/test-task/model-metadata criteria, and ' +
        'must NOT be re-decomposed. Mention such features as non-blocking notes only. ' +
        'Never ask the planner to create tasks that duplicate closed work.',
        'DISPATCHABILITY -- doers can only claim issue_type=task beads. If any OPEN ' +
        'bug-type bead in scope is a childless leaf (no task-type children, so it ' +
        'would be dispatched to a doer directly), the plan is NOT approvable: return ' +
        'CHANGES_NEEDED asking the planner to decompose that bug into task-type ' +
        'children. This does not apply to features covered by the pending-closure ' +
        'rule above.',
        // Mirrors buildPlannerPrompt's REGRESSION EXCEPTION clause; the two
        // must state the same rule or planner and plan-reviewer disagree.
        'REGRESSION EXCEPTION to the pending-closure rule -- for OPEN BUG-type beads ' +
        'only: if a bug\'s task children are all closed but its own notes record the ' +
        'defect still reproducing AFTER those children closed (fresh evidence from a ' +
        'later integration/test run: "recurred", "still reproduces", "fix did not ' +
        'hold"), it is a REGRESSION, not pending-closure housekeeping. Such a bug with ' +
        'no NEW open task children addressing the fresh evidence makes the plan NOT ' +
        'approvable: return CHANGES_NEEDED asking the planner to add a new fix task ' +
        '(targeting the residual mechanism the latest evidence names, never ' +
        'duplicating the closed fix) plus a [test] task. A bug whose notes show no ' +
        'post-closure recurrence stays under the pending-closure rule as before.',
    );

    // Rounds after the first carry every earlier round's verdict for this same
    // scope/cycle so the plan-reviewer can honor plan-reviewer.md's
    // no-goalpost-moving rule. Absent on round 1. Each verdict's notes are the
    // plan-reviewer's own free text, so they are wrapped as untrusted content.
    if (priorRoundVerdicts.length > 0) {
        lines.push(
            'Prior-round verdicts for THIS SAME review cycle (most recent last) -- per the ' +
            'no-goalpost-moving rule in your agent contract, a resolution an earlier round ' +
            'explicitly named acceptable is SETTLED: accept it again this round unless you ' +
            'can name specific NEW evidence, and never re-litigate it with a different ' +
            'demanded resolution.'
        );
        for (const { round, verdict, notes } of priorRoundVerdicts) {
            lines.push(wrapUntrustedBlock(
                `plan-reviewer.round-${round}-verdict`,
                `round ${round} verdict: ${verdict}\nnotes: ${notes || '(no notes)'}`
            ));
        }
    }

    return lines.join('\n\n');
}

/**
 * Builds the self-contained "group ready beads into streaks" prompt.
 * @param {{ readyBeadIds: string[] }} opts
 * @returns {string}
 */
export function buildStreakAssignmentPrompt({ readyBeadIds }) {
    return [
        'Group the following ready beads into logical development streaks ' +
        '(beads that must be worked sequentially by the SAME streak; ' +
        'independent beads should be their own streak so they can be worked ' +
        'in parallel by different doers).',
        `Ready bead ids: ${readyBeadIds.join(', ')}`,
        'Every ready bead id listed above must appear in exactly one streak -- ' +
        'no bead id may be omitted, duplicated, or invented.',
        'Return every bead id EXACTLY as listed above, character for character, ' +
        'including its full prefix. Never shorten, abbreviate, or strip a ' +
        'common-looking prefix: ids from different scopes do not necessarily ' +
        'share one, and any id that does not match the list verbatim is rejected.',
        'This is the complete input. Do not run bd, git, or any other command, ' +
        'and do not read any files to investigate further -- respond immediately ' +
        'using only the schema, based solely on the bead ids given above.',
    ].join('\n\n');
}

/**
 * Builds the self-contained doer dispatch prompt for one streak. `feedback`
 * carries only the bead(s) this streak owns -- never a blanket broadcast of
 * the whole reviewer verdict to every doer -- and is wrapped as untrusted
 * inter-agent content (contracts.mjs `wrapUntrustedBlock`). `branch` is the
 * sprint track branch and is always spelled out: doer.md requires it, and a
 * doer dispatched without one must return "BLOCKED" rather than guess whatever
 * branch happens to be checked out.
 * `kbKnowledge` carries the entries kb_session_prime returned for this member
 * (see kbKnowledgeBlock): a non-maintainer member's own KB is not primed, so
 * this prompt is its reliable route to prior knowledge.
 * `kbBlock`, when an array, is the engine-gated KNOWLEDGE BANK block
 * (kb-injection.mjs) and replaces `kbKnowledge`: [] means none is injected.
 * @param {{ beadIds: string[], branch: string, feedback: string|null, kbKnowledge?: object[], kbBlock?: string[] }} opts
 * @returns {string}
 */
export function buildDoerPrompt({ beadIds, branch, baseBranch, feedback, kbKnowledge, kbBlock }) {
    const lines = [
        `Sprint track branch to work on: ${branch}. Work on this branch only; do not push to the base branch.`,
        `Assigned bead ids (comma-separated): ${beadIds.join(', ')}`,
        'Work each assigned bead per your agent contract: read `bd show <id>` for its ' +
        'full acceptance criteria, implement and verify the change, then `bd close <id>` ' +
        'once it is done. Return ONLY the JSON object the schema below describes.',
        // Stated in the dispatch prompt so CLAUDE.md's permission-block policy
        // travels with every doer regardless of what its agent file says.
        'PERMISSION BLOCKS MUST BE SURFACED, NOT ROUTED AROUND: if any tool or git ' +
        'invocation (e.g. Edit/Write, git push) is blocked by the permission layer, STOP ' +
        'and return status "BLOCKED", with the block in `notes` and the bead(s) it stops in ' +
        '`blockedIds` -- do NOT substitute a ' +
        'Bash heredoc/`cat > file`, a wrapper script, an alternate binary, or any other ' +
        'workaround whose purpose is to bypass the block, even for a brand-new file and ' +
        'even if you judge the underlying operation safe. This matches this repo\'s ' +
        'CLAUDE.md permission-block policy.',
        ...[projectRequirementsLine(baseBranch)].filter(Boolean),
        ...(Array.isArray(kbBlock) ? kbBlock : kbKnowledgeBlock(kbKnowledge)),
    ];
    if (feedback) {
        lines.push(
            'Feedback from the previous review round for these specific bead(s) -- ' +
            'address every point before closing again:'
        );
        lines.push(wrapUntrustedBlock('reviewer.notes', feedback));
    }
    return lines.join('\n\n');
}

/**
 * The review diff range `<merge-base-sha>..<branch>`. The SHA is the fork point
 * the engine computed on the reviewer's member after fetching the base branch
 * (resolveReviewMergeBase in git-topology.mjs); a bare `<base>..<branch>` would
 * name the member's local base branch, which the engine never updates. A
 * missing or malformed SHA throws -- a reviewer prompt is never built without it.
 * @param {string} mergeBaseSha
 * @param {string} branch
 * @returns {string}
 */
export function reviewDiffRange(mergeBaseSha, branch) {
    if (typeof mergeBaseSha !== 'string' || !/^[0-9a-f]{40,64}$/i.test(mergeBaseSha)) {
        throw new Error(`review prompt requires the merge-base commit SHA of the base branch and '${branch}' (got ${JSON.stringify(mergeBaseSha)}).`);
    }
    return `${mergeBaseSha}..${branch}`;
}

function reviewDiffRangeLine(range, baseBranch) {
    return `Diff range to review: ${range} (the merge base of origin/${baseBranch} and the sprint branch, up to the branch). ` +
        `Use exactly this range for every git diff and git log you run (for example: git diff ${range}, git log ${range}); ` +
        `do not diff against the local '${baseBranch}' branch or origin/${baseBranch} directly.`;
}

/** Character cap on the prior-round findings summary fed to a fresh reviewer. */
export const PRIOR_REVIEW_FINDINGS_CAP = 3000;

/**
 * Bounded summary of the previous review round's verdict in this cycle, for a
 * fresh reviewer session that has no memory of it. Empty when there is none.
 * @param {{ verdict?: string, notes?: string, reopenIds?: Array<string|{id?: string, reason?: string}>, newTasks?: Array<{title?: string}> }|undefined} prior
 * @returns {string[]}
 */
function priorReviewFindingsBlock(prior) {
    if (!prior || typeof prior !== 'object') return [];
    // Ids only, whatever the entry shape: a bead id string or an {id, reason}
    // entry (the verdict is normalized to strings at dispatchReview, but an
    // object must still never render as [object Object]).
    const reopen = (Array.isArray(prior.reopenIds) ? prior.reopenIds : [])
        .map((e) => (typeof e === 'string' ? e : (e && typeof e.id === 'string' ? e.id : '')))
        .filter(Boolean);
    const titles = (Array.isArray(prior.newTasks) ? prior.newTasks : [])
        .map((t) => (t && typeof t.title === 'string' ? t.title : ''))
        .filter(Boolean);
    let summary = [
        `verdict: ${prior.verdict ?? '(unknown)'}`,
        `reopenIds: ${reopen.join(', ') || '(none)'}`,
        `newTasks: ${titles.join(' | ') || '(none)'}`,
        `notes: ${typeof prior.notes === 'string' ? prior.notes : ''}`,
    ].join('\n');
    if (summary.length > PRIOR_REVIEW_FINDINGS_CAP) {
        summary = summary.slice(0, PRIOR_REVIEW_FINDINGS_CAP) + '\n[...truncated]';
    }
    return [
        'This is a fresh review session; an earlier review round in this same cycle already ran. '
        + 'Its findings are summarized below so you can check whether the follow-up work addressed them. '
        + 'Still verify against the actual diff yourself.',
        wrapUntrustedBlock('prior-round.review-findings', summary),
    ];
}

export function buildReviewerPrompt({ beadIds, acceptanceCriteriaJson, baseBranch, branch, mergeBaseSha, goal, kbCandidates, kbKnowledge, kbBlock, priorRoundFindings }) {
    const range = reviewDiffRange(mergeBaseSha, branch);
    const ids = Array.isArray(beadIds) ? beadIds : [];
    const scopeWide = ids.length === 0;
    // Scope-wide re-reviews are fed `bd list --json` (the whole remaining
    // scope); per-bead reviews are fed `bd show --json`. Label the untrusted
    // block with the command that actually produced it.
    const scopeCommand = scopeWide ? 'bd list --json' : 'bd show --json';
    return [
        scopeWide
            ? 'Re-review the CURRENT state of the entire sprint scope. No bead ids are named '
              + 'because no goal-priority beads remain open -- that is precisely the question you '
              + 'are being asked to settle: judge the delivered work as a whole and decide whether '
              + 'this sprint is genuinely complete.'
            : `Review the work just done for the following bead id(s): ${ids.join(', ')}.`,
        scopeWide
            ? 'The full sprint scope, from `bd list --json`:'
            : 'Full task detail (including acceptance criteria), from `bd show --json`:',
        wrapUntrustedBlock(scopeCommand, acceptanceCriteriaJson),
        reviewDiffRangeLine(range, baseBranch),
        ...[projectRequirementsLine(baseBranch)].filter(Boolean),
        ...priorReviewFindingsBlock(priorRoundFindings),
        // Without an explicit scope clause a reviewer can withhold APPROVED
        // over below-goal work the sprint deliberately defers, which starves
        // the completion gate (zero open goal beads AND an APPROVED verdict).
        ...(goal ? [
            `SPRINT SCOPE: this sprint's goal priority is ${goal}. Judge your verdict ` +
            (scopeWide
                ? `ONLY against work at or above that goal priority. `
                : `ONLY against the named bead id(s) above and other work at or above that `
                  + `goal priority. `) +
            `Features/beads BELOW the goal priority (e.g. P3 when the ` +
            `goal is P1/P2) are DEFERRED BY DESIGN to a later sprint: their absence ` +
            `from the diff is correct, must not block APPROVED, must not appear in ` +
            `reopenIds, and may be mentioned in notes only.` +
            (scopeWide
                ? ''
                : ` EXCEPTION: a below-goal bead id named above is this sprint's OWN work -- if it ` +
                  `needs rework (for example it broke the build or tests), name it in reopenIds.`),
        ] : []),
        // apra-fleet-0ef: the reviewer is the ONLY role permitted to mint
        // CONFIRMED, and this block is its only source of promotable ids: without
        // it `kb_promotions` comes back empty on every round. The engine reads the
        // candidates and executes; the judgment stays with the reviewer, which may
        // read a listed entry in full with kb_query but never records a decision.
        // Prior knowledge FIRST, then the promotion candidates: the reviewer
        // judges the work against what the repo already knows before it decides
        // which of this sprint's captures earned CONFIRMED.
        ...(Array.isArray(kbBlock) ? kbBlock : kbKnowledgeBlock(kbKnowledge)),
        ...kbPromotionBlock(kbCandidates),
        // No demotion block: demotion candidates are offered at the final
        // verdict only (buildFinalVerdictPrompt).
        'Do NOT run any `bd` command yourself and do NOT mutate beads directly in any way ' +
        '(no bd update, bd close, bd create, etc.) -- the orchestrator applies your ' +
        '`reopenIds` via `bd update <id> --status=open` and creates your `newTasks` via ' +
        '`bd create`. Return each `reopenIds` entry as `{ id, reason }` with ONE reason per ' +
        'reopened bead (why THIS bead needs rework, one or two sentences, first sentence ' +
        'self-contained); the orchestrator records that reason on that bead. A bare id string ' +
        'is deprecated. Optionally include `replanIds`: a SUBSET of the ids you also named in ' +
        '`reopenIds` above whose acceptance criteria are themselves defective (not fixable by ' +
        're-development) and need a planner pass before the next dispatch, scoped to this ' +
        'cycle. An id you did not also name in `reopenIds` is dropped and never reaches the ' +
        'scoped-replan machinery, so only list ids you are reopening. ' +
        'Set `buildFailing: true` when the build or test suite fails on the branch under review ' +
        '(omit it or set false when they pass): on CHANGES_NEEDED the orchestrator then guarantees ' +
        'a fix is dispatched even if none of your reopenIds can be reopened. ' +
        'Return ONLY the JSON object the schema below describes; never touch beads yourself.',
    ].join('\n\n');
}

// How many closed beads the Final Review prompt lists, and how much of each
// close reason it shows.
const CLOSED_BEADS_LISTED = 50;
const CLOSE_REASON_MAX_CHARS = 300;

/**
 * The closed beads the Final Review is shown so it does not file them again:
 * newest closed first, then by id, rows without a close time last. The bead
 * lines are agent/human free text and go inside the untrusted block; the
 * instruction and the omitted count are the engine's own and stay outside it.
 * @param {Array<{ id: string, title?: string, closed_at?: string, close_reason?: string }>} closedBeads
 * @returns {string[]} prompt paragraphs; empty when nothing is closed
 */
function closedBeadsBlock(closedBeads) {
    const rows = (Array.isArray(closedBeads) ? closedBeads : []).filter((b) => b && b.id);
    if (rows.length === 0) return [];
    const oneLine = (text) => (typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '');
    const closedTime = (b) => {
        const time = Date.parse(b.closed_at);
        return Number.isNaN(time) ? -Infinity : time;
    };
    const sorted = [...rows].sort((a, b) => {
        const [ta, tb] = [closedTime(a), closedTime(b)];
        if (ta !== tb) return ta > tb ? -1 : 1;
        return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
    });
    const listed = sorted.slice(0, CLOSED_BEADS_LISTED).map((b) => {
        const full = oneLine(b.close_reason);
        const reason = full.length > CLOSE_REASON_MAX_CHARS
            ? `${full.slice(0, CLOSE_REASON_MAX_CHARS)} [...truncated]`
            : full || '(no reason recorded)';
        return `- ${b.id}: ${oneLine(b.title) || '(no title)'} -- close reason: ${reason}`;
    });
    const omitted = sorted.length - listed.length;
    return [
        'Closed beads, most recently closed first. Do not file a `newTasks` entry that repeats one of ' +
        'them unless you have new evidence, and state that evidence in the new task: a closed bead may ' +
        'have been closed on purpose by a person.' +
        (omitted > 0 ? ` ${omitted} more closed bead(s) are not listed.` : ''),
        wrapUntrustedBlock('closed-beads', listed.join('\n')),
    ];
}

/**
 * Builds the self-contained Final Review prompt (finalVerdict schema),
 * embedding the evidence the orchestrator gathered over the run -- sprint
 * scope, branch and base branch so the reviewer can diff for itself, and the
 * bead-count / deploy / integ-test outcomes -- so a returned PASS rests on
 * something concrete instead of being a rubber stamp.
 * @param {{
 *   targetIssues: string[], branch: string, baseBranch: string, goal: string,
 *   cyclesRun: number, closedCount: number, openAtGoalCount: number,
 *   deployFailures: Array<{cycle: number, notes: string}>,
 *   integFailures: Array<{cycle: number, notes: string, bugsFiled: string[]}>,
 *   rejectedNewTasks: Array<{cycle: number, reason: string, raw: object}>,
 *   unclosedVerifyIds?: string[],
 *   deferredAtGoalIds?: string[],
 *   requirementsFile?: string,
 *   requirementsContent?: string|null,
 * }} opts
 * @returns {string}
 */
export function buildFinalVerdictPrompt({ targetIssues, branch, baseBranch, mergeBaseSha, goal, cyclesRun, closedCount, openAtGoalCount, deployFailures, integFailures, rejectedNewTasks = [], unclosedVerifyIds = [], deferredAtGoalIds = [], kbCandidates, kbDemoteCandidates, kbKnowledge, kbBlock, requirementsFile, requirementsContent, closedBeads = [], cycleLedger = '' }) {
    const range = reviewDiffRange(mergeBaseSha, branch);
    const lines = [
        `Final review for sprint scope issue id(s): ${targetIssues.join(', ')}.`,
        `Branch: ${branch} (base: ${baseBranch}). Goal priority: ${goal}. The sprint ran ${cyclesRun} cycle(s).`,
        `Evidence: ${closedCount} bead(s) closed in scope; ${openAtGoalCount} bead(s) still open at or above goal priority ${goal}.`,
        `The evidence above (bead counts, deploy/integ outcomes) is a summary, not proof -- it reflects what the sprint claims, not what the code does. You MUST review the actual net diff yourself before returning PASS; a PASS grounded only in bead-closure counts is not acceptable. ${reviewDiffRangeLine(range, baseBranch)} Review it as a whole against what closed -- net changes vs. the beads claimed done, not a commit-by-commit walk.`,
    ];
    if (deployFailures.length > 0) {
        lines.push(
            `Deploy phase FAILED in ${new Set(deployFailures.map((d) => d.cycle)).size} cycle(s) (${deployFailures.length} attempt(s)): ` +
            deployFailures.map((d) => `C${d.cycle}: ${d.notes}`).join(' | ')
        );
    }
    if (integFailures.length > 0) {
        lines.push(
            'An unrelated bug an integration run came across does not count as a failure; it has its own bead. ' +
            `Integration tests FAILED in ${integFailures.length} cycle(s): ` +
            integFailures.map((d) => `C${d.cycle} (bugsFiled: ${d.bugsFiled.join(', ') || 'none'}): ${d.notes}`).join(' | ')
        );
    }
    if (typeof cycleLedger === 'string' && cycleLedger.trim()) {
        // Engine facts per cycle (./cycle-ledger.mjs): which cycle deployed,
        // tested and tore down what, and which instance an earlier sprint
        // left -- so a role's claim is not taken for a fact.
        lines.push(cycleLedger);
    }
    if (rejectedNewTasks.length > 0) {
        // newTasks rejected by validateNewTask are non-fatal to the sprint but
        // must still reach a human, so they are surfaced in the same evidence
        // block the final reviewer reads.
        lines.push(
            `${rejectedNewTasks.length} reviewer-proposed newTask(s) were REJECTED (not created via bd create) for failing input validation: ` +
            rejectedNewTasks.map((r) => `C${r.cycle}: ${r.reason}`).join(' | ')
        );
    }
    if (unclosedVerifyIds.length > 0) {
        // apra-fleet-jfo.2: verify-routed beads (implementation-complete,
        // all children closed, awaiting real integration-test
        // re-verification) are decomposed parents, so they are excluded
        // from `openAtGoalCount` above no matter their status -- do not let
        // their absence from that count read as "done".
        lines.push(
            `${unclosedVerifyIds.length} verify-routed bead(s) are STILL OPEN and were never confirmed working ` +
            `against the deployed build this sprint (most likely because Deploy failed before IntegTest could ` +
            `attempt them): ${unclosedVerifyIds.join(', ')}. These do NOT count toward openAtGoalCount above ` +
            `(decomposed-parent beads are excluded from that count), so do not treat 0 open-at-goal as ` +
            `evidence these are done -- treat each one as an open, unverified target when deciding PASS/FAIL.`
        );
    }
    if (deferredAtGoalIds.length > 0) {
        // apra-fleet-rp7a.1: deferred beads at/above goal priority are excluded
        // from `openAtGoalCount` above, because the Develop loop dispatches from
        // `bd --ready`, which never offers a deferred bead -- so no cycle could
        // have advanced them and counting them as open made completion
        // unreachable. They are still a DECISION a human made about this
        // sprint's scope, so state them rather than letting them vanish behind
        // a count of zero.
        lines.push(
            `${deferredAtGoalIds.length} bead(s) at/above goal priority ${goal} are DEFERRED and were treated as out of ` +
            `scope for this sprint: ${deferredAtGoalIds.join(', ')}. These do NOT count toward openAtGoalCount above ` +
            `(a deferred bead is never dispatchable, so the sprint could not have worked it). Judge PASS/FAIL on what was ` +
            `actually in scope, but say so in your notes if deferring any of these means the sprint's stated goal was not really met.`
        );
    }
    lines.push(
        'CI is out of scope for this verdict: if the only criterion still unmet on a bead (including a ' +
        'verify-routed bead listed above) is a CI-status criterion (for example "CI is green"), that is NOT ' +
        'a reason to FAIL. Nothing in this sprint triggers, waits for or judges CI. Judge only what the ' +
        'diff, the tests the sprint ran and the beads evidence show.'
    );
    // Traceability: what was asked for vs. what was delivered. Bead closure
    // only proves the beads' own criteria; a requirement the plan never
    // decomposed is invisible to every earlier review.
    lines.push(...sprintRequirementsLines(
        requirementsFile,
        requirementsContent,
        'Report requirement coverage in `notes`: for each requirement, say whether the delivered diff meets it, ' +
        'it was deferred, or nothing covers it, citing beads or files. A requirement a closed bead claims to meet ' +
        'that the diff does not meet is a reason to FAIL and to reopen that bead. An in-scope requirement that ' +
        'nothing covers belongs in `newTasks`.'
    ));
    const finalProjectRequirements = projectRequirementsLine(baseBranch);
    if (finalProjectRequirements) lines.push(finalProjectRequirements);
    lines.push(
        'Return the verdict PASS or FAIL, grounded in the evidence above. This is the final review: ' +
        'PASS and FAIL replace the per-round verdicts (APPROVED, CHANGES_NEEDED, NEEDS-DECISION) in your role instructions -- ' +
        'never rubber-stamp PASS regardless of open goal-priority beads or deploy/integration failures.'
    );
    lines.push(
        // Single-quoted (not a template literal) on purpose: the `notes`
        // markdown code spans below are agent-prompt PROSE, never a dispatched
        // command string, and spelling them as escaped backticks inside a
        // template literal is exactly the construct shell-command-guard.mjs
        // flags. Plain concatenation keeps the emitted text byte-identical.
        'Keep `notes` focused and put the most important findings first: they are embedded into the ' +
        'pull request this sprint raises, after the sprint verdict and the merge assessment. Each ' +
        'hosting provider limits how long a pull request description may be; notes that do not fit ' +
        'continue in pull request comments posted below the description, so nothing is dropped, but ' +
        'a reviewer reads the description first.'
    );
    lines.push(
        'Return any actionable findings as `newTasks` (title, description, priority each) so they ' +
        'persist in beads for the next sprint -- notes alone do not reach the backlog. This applies ' +
        'on BOTH verdicts, not just FAIL: a PASS can still have real secondary findings (a defect that ' +
        'does not block this epic\'s own acceptance criteria, a missing test, a follow-up worth tracking) ' +
        'that would otherwise be lost prose with no way for a future sprint to act on them. One task per ' +
        'distinct finding; reference concrete files/tests in each description. Omit newTasks or return ' +
        '[] only when you have nothing further to flag.'
    );
    lines.push(
        'If any ALREADY-CLOSED bead should be reopened -- e.g. it was closed on insufficient evidence, ' +
        'or a defect remains in work already marked done -- return it in `reopenIds` as ' +
        '`{ id, reason }`. Every entry needs its OWN specific reason (not a shared blanket note): the ' +
        'orchestrator appends `reason` verbatim as a durable note on that exact bead, so a vague or ' +
        'missing reason is useless to whoever reads it later. Do not use reopenIds for beads that were ' +
        'never closed -- that is what `newTasks` is for.'
    );
    lines.push(...closedBeadsBlock(closedBeads));
    lines.push(
        'NEVER touch beads yourself (no bd create/update/reopen) -- the orchestrator applies your ' +
        'newTasks and reopenIds.'
    );
    lines.push(
        // Single-quoted on purpose, like the notes paragraph above: the code
        // spans are agent-prompt prose, never a dispatched command string.
        'Also return a `merge_assessment` object: a risk/value assessment of merging this sprint\'s net diff, ' +
        'shown near the top of the pull request description so whoever merges sees it first. Give every field, ' +
        'each a short plain-text answer grounded in the diff and the evidence above: ' +
        '`value` (what merging delivers), ' +
        '`risk` (what could go wrong, how likely and how severe), ' +
        '`default_path_changes` (behaviour that changes for users who change nothing -- say "none" if none), ' +
        '`blast_radius` (which components, users or workflows are affected if a change is wrong), ' +
        '`upgrade_impact` (what an existing installation must do or will notice on upgrade -- say "none" if none), ' +
        '`proof` (the evidence that it works, and what is still unproven), ' +
        '`recommendation` (exactly one of ' + MERGE_RECOMMENDATIONS.map((r) => '`' + r + '`').join(', ') + ') and ' +
        '`reason` (why that recommendation; for `merge_after_proof`, name the proof still needed). ' +
        'Recommend `merge` only when the proof covers the risk, `merge_after_proof` when the change looks right ' +
        'but a named check is still missing, and `do_not_merge` when the change is wrong or its risk outweighs its value. ' +
        'Keep the whole assessment brief: it shares the pull request description length limit with `notes`.'
    );
    // apra-fleet-nx7: the Final Review is the best-positioned promoter in the
    // whole run -- it has read the entire diff, run the full suite and judged the
    // sprint as a whole, which is exactly the evidence standard reviewer.md
    // demands before minting CONFIRMED. It used to receive no candidate block at
    // all (0ef wired kbCandidates through buildReviewerPrompt only), so anything
    // captured in a sprint's LAST round reached this reviewer and nobody else,
    // and was stranded at INFERRED forever.
    lines.push(...(Array.isArray(kbBlock) ? kbBlock : kbKnowledgeBlock(kbKnowledge)));
    lines.push(...kbPromotionBlock(kbCandidates));
    lines.push(...kbDemotionBlock(kbDemoteCandidates));
    return lines.join('\n\n');
}

/**
 * Builds the self-contained Harvester dispatch prompt, wiring the four inputs
 * harvester.md requires -- analysisArtifactFile, analysisText, baseBranch and
 * branch -- with real, runner-computed values. The vendored input schema is
 * deliberately not loosened to accommodate missing values; supplying them is
 * the caller's job.
 * @param {{ branch: string, baseBranch: string, targetIssues: string[], analysisArtifactFile: string, analysisText: string }} opts
 * @returns {string}
 */
export function buildHarvesterPrompt({ branch, baseBranch, targetIssues, analysisArtifactFile, analysisText, kbReview }) {
    // analysisText is orchestrator-computed, not another agent's output, so
    // wrapUntrustedBlock does not apply. It still gets a fence sized past the
    // longest backtick run in it, so a literal fence line inside the content
    // (the cost block is itself fenced) cannot terminate it early.
    const fence = (content) => '`'.repeat(Math.max(3, (content.match(/`+/g) || []).reduce((m, r) => Math.max(m, r.length), 0) + 1));
    const analysisFence = fence(analysisText);
    return [
        `Harvest durable knowledge for sprint scope issue id(s): ${targetIssues.join(', ')}.`,
        `Branch: ${branch} (base: ${baseBranch}).`,
        'Update docs/ and README, and defer low-priority issues, per your agent contract.',
        `analysisArtifactFile: ${analysisArtifactFile}`,
        `analysisText (pre-computed by the orchestrator -- write verbatim to analysisArtifactFile, per Step 1 of your contract):\n${analysisFence}\n${analysisText}\n${analysisFence}`,
        ...kbHarvestReviewBlock(kbReview),
    ].join('\n\n');
}
