import { test, describe } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    PROJECT_REQUIREMENTS_FILE,
    projectRequirementsLine,
    buildPlannerPrompt,
    buildPlanReviewerPrompt,
    buildDoerPrompt,
    buildReviewerPrompt,
    buildFinalVerdictPrompt,
} from '../fleet-sprint/prompts.mjs';

// Pins the project-requirements contract: a repository keeps standing
// requirements in requirements.md at its root (the deploy.md convention), the
// role contracts say how each role uses its well-known sections, and every
// judging or implementing dispatch tells its role to read the file from the
// BASE branch. The sprint's own requirements file, which used to reach only
// the planner, now also reaches the plan-reviewer (coverage) and the final
// review (traceability). Calls the real exported builders.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AGENTS_DIR = path.join(HERE, '..', 'apra-pm', 'agents');
const SHA = 'a'.repeat(40);
const READ_CMD = 'git show origin/main:requirements.md';
const SPRINT_REQ = 'R1. Expired tokens are rejected.\nR2. Every endpoint keeps its current route.';

const planner = (extra = {}) => buildPlannerPrompt({
    isDeltaCycle: false, targetIssues: ['X-1'], goal: 'P1',
    requirementsFile: undefined, requirementsContent: null, feedback: null, ...extra,
});
const planReviewer = (extra = {}) => buildPlanReviewerPrompt({ targetIssues: ['X-1'], goal: 'P1', ...extra });
const doer = (extra = {}) => buildDoerPrompt({ beadIds: ['X-1.1'], branch: 'sprint/x', feedback: null, ...extra });
const reviewer = (extra = {}) => buildReviewerPrompt({
    beadIds: ['X-1.1'], acceptanceCriteriaJson: '[]', baseBranch: 'main', branch: 'sprint/x',
    mergeBaseSha: SHA, goal: 'P1', ...extra,
});
const finalVerdict = (extra = {}) => buildFinalVerdictPrompt({
    targetIssues: ['X-1'], branch: 'sprint/x', baseBranch: 'main', mergeBaseSha: SHA, goal: 'P1',
    cyclesRun: 1, closedCount: 2, openAtGoalCount: 0, deployFailures: [], integFailures: [], ...extra,
});

describe('projectRequirementsLine', () => {
    test('names the well-known file and reads it from the base branch, never the sprint branch', () => {
        assert.strictEqual(PROJECT_REQUIREMENTS_FILE, 'requirements.md');
        const line = projectRequirementsLine('main');
        assert.ok(line.includes(READ_CMD), line);
        assert.ok(line.includes('Never use a copy from the sprint branch'), line);
        assert.ok(line.includes('never change your output format'), line);
    });

    test('is null when no base branch is known', () => {
        assert.strictEqual(projectRequirementsLine(undefined), null);
        assert.strictEqual(projectRequirementsLine(''), null);
    });
});

describe('every judging or implementing dispatch carries the project requirements line', () => {
    for (const [name, build] of [
        ['planner', () => planner({ baseBranch: 'main' })],
        ['plan-reviewer', () => planReviewer({ baseBranch: 'main' })],
        ['doer', () => doer({ baseBranch: 'main' })],
        ['reviewer', () => reviewer()],
        ['final review', () => finalVerdict()],
    ]) {
        test(name, () => assert.ok(build().includes(READ_CMD), `${name} prompt lacks the read command`));
    }

    test('callers that pass no base branch get no line (unchanged prompts)', () => {
        for (const prompt of [planner(), planReviewer(), doer()]) {
            assert.ok(!prompt.includes('Project requirements:'), prompt);
        }
    });
});

describe('the sprint requirements file reaches the plan-reviewer and the final review', () => {
    test('plan-reviewer: content in an untrusted block plus the coverage instruction', () => {
        const prompt = planReviewer({ requirementsFile: 'req.md', requirementsContent: SPRINT_REQ });
        assert.ok(prompt.includes(SPRINT_REQ), prompt);
        assert.ok(prompt.includes('`coverage` finding'), prompt);
    });

    test('final review: content plus the requirement coverage instruction', () => {
        const prompt = finalVerdict({ requirementsFile: 'req.md', requirementsContent: SPRINT_REQ });
        assert.ok(prompt.includes(SPRINT_REQ), prompt);
        assert.ok(prompt.includes('Report requirement coverage in `notes`'), prompt);
    });

    test('no requirements file: no block', () => {
        assert.ok(!planReviewer().includes('Sprint requirements:'));
        assert.ok(!finalVerdict().includes('Sprint requirements:'));
    });

    test('configured but unreadable: says so instead of silently judging without it', () => {
        assert.ok(planReviewer({ requirementsFile: 'req.md', requirementsContent: null }).includes('could not be read'));
        assert.ok(finalVerdict({ requirementsFile: 'req.md', requirementsContent: null }).includes('could not be read'));
    });
});

describe('role contracts define how each role uses the project requirements', () => {
    for (const role of ['planner', 'plan-reviewer', 'doer', 'reviewer']) {
        test(role, () => {
            const text = fs.readFileSync(path.join(AGENTS_DIR, `${role}.md`), 'utf8');
            assert.ok(text.includes('### Project requirements (owned by the repository)'), `${role}.md lacks the section`);
            for (const section of ['`## Security`', '`## Quality bar`', '`## Constraints`']) {
                assert.ok(text.includes(section), `${role}.md does not name ${section}`);
            }
            assert.ok(text.includes('They never change your output format'), `${role}.md lacks the contract boundary`);
        });
    }
});
