import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import Ajv from 'ajv';

import {
    FALLBACK_SCHEMAS, PACKAGE_LOCAL_SCHEMAS_DIR, loadSchemaFileFrom, validateVerdict,
} from '../fleet-sprint/contracts.mjs';
import {
    parseReviewerReopenEntry, normalizeReviewerVerdict, applyGuardedReopens, foldReplanIds,
    isReviewerContractViolation,
} from '../fleet-sprint/beads-transitions.mjs';
import { reviewerReopenEntries } from '../fleet-sprint/decisions.mjs';
import { buildReviewerPrompt } from '../fleet-sprint/runner.js';

// =============================================================================
// The per-round reviewer / Re-Review reopenIds contract: each entry is
// {id, reason}; a bare bead id string is still accepted for one release and
// takes the verdict notes as its reason. The verdict is normalized ONCE at the
// verdict boundary (normalizeReviewerVerdict, called by runner.js
// dispatchReview) so every downstream consumer sees plain string ids.
//
// REVERT GUARD: reverting the schema change (reopenIds items back to
// { type: 'string' } in reviewer-output.json and FALLBACK_reviewerVerdict)
// makes the "object entries validate" assertions in the first describe block
// fail -- specifically `assert.equal(v(objectVerdict), true, ...)` for each of
// the three validators (canonical file, contracts.mjs fallback, and the
// wired validateVerdict).
// =============================================================================

const ajv = new Ajv({ strict: false });
const canonical = loadSchemaFileFrom(PACKAGE_LOCAL_SCHEMAS_DIR, 'reviewer-output');
const { version: _version, ...canonicalNoVersion } = canonical;
const validateCanonical = ajv.compile({ ...canonicalNoVersion, $id: 'test-canonical-reviewer' });
const validateFallback = ajv.compile({ ...FALLBACK_SCHEMAS.reviewerVerdict, $id: 'test-fallback-reviewer' });
const validateWired = (data) => validateVerdict('reviewerVerdict', data).valid;

const base = { verdict: 'CHANGES_NEEDED', notes: 'Blanket notes.', newTasks: [] };
const objectVerdict = { ...base, reopenIds: [{ id: 'x-1', reason: 'Tests missing for the new path.' }] };
const stringVerdict = { ...base, reopenIds: ['x-1'] };
const mixedVerdict = { ...base, reopenIds: ['x-1', { id: 'x-2', reason: 'Build red.' }] };

const VALIDATORS = [
    ['canonical reviewer-output.json', validateCanonical],
    ['contracts.mjs fallback', validateFallback],
    ['wired validateVerdict', validateWired],
];

describe('reviewer reopenIds schema accepts {id, reason} entries and bare strings', () => {
    for (const [name, v] of VALIDATORS) {
        test(`${name}: object entries validate`, () => {
            assert.equal(v(objectVerdict), true, `${name} must accept reopenIds [{id, reason}]`);
        });
        test(`${name}: bare string entries validate (one-release compatibility)`, () => {
            assert.equal(v(stringVerdict), true, `${name} must accept reopenIds ['<id>']`);
        });
        test(`${name}: a mixed array validates`, () => {
            assert.equal(v(mixedVerdict), true, `${name} must accept a mixed reopenIds array`);
        });
        test(`${name}: an object entry missing id or reason is refused`, () => {
            assert.equal(v({ ...base, reopenIds: [{ id: 'x-1' }] }), false);
            assert.equal(v({ ...base, reopenIds: [{ reason: 'why' }] }), false);
        });
    }

    test('the fallback mirrors the canonical reopenIds definition (modulo descriptions)', () => {
        const strip = (node) => JSON.parse(JSON.stringify(node, (k, val) => (k === 'description' ? undefined : val)));
        assert.deepEqual(strip(FALLBACK_SCHEMAS.reviewerVerdict.properties.reopenIds),
            strip(canonical.properties.reopenIds));
    });
});

describe('the reopen-entry normalizer', () => {
    test('a bare string maps to {id, reason: verdict notes}', () => {
        assert.deepEqual(parseReviewerReopenEntry(' x-1 ', '  Blanket notes.  '), { id: 'x-1', reason: 'Blanket notes.' });
        assert.deepEqual(parseReviewerReopenEntry('x-1', undefined), { id: 'x-1', reason: '' });
    });

    test('an object entry keeps its own reason', () => {
        assert.deepEqual(parseReviewerReopenEntry({ id: 'x-2', reason: 'Own reason.' }, 'Blanket.'), { id: 'x-2', reason: 'Own reason.' });
    });

    test('an object missing id or reason is refused', () => {
        assert.ok(parseReviewerReopenEntry({ id: 'x-1' }, 'n').error);
        assert.ok(parseReviewerReopenEntry({ reason: 'r' }, 'n').error);
        assert.ok(parseReviewerReopenEntry({ id: 'x-1', reason: '   ' }, 'n').error);
        assert.ok(parseReviewerReopenEntry(42, 'n').error);
    });

    test('normalizeReviewerVerdict: string ids plus a reasons map; refused entries are reported and never reopened', () => {
        const logs = [];
        const out = normalizeReviewerVerdict({
            ...base,
            reopenIds: ['x-1', { id: 'x-2', reason: 'Build red.' }, { id: 'x-3' }],
        }, { log: (m) => logs.push(m), logPrefix: 'Reviewer reopenIds' });
        assert.deepEqual(out.reopenIds, ['x-1', 'x-2']);
        assert.deepEqual(out.reopenReasons, { 'x-1': 'Blanket notes.', 'x-2': 'Build red.' });
        assert.equal(out.reopenRefused.length, 1);
        assert.equal(logs.length, 1);
        assert.ok(logs[0].startsWith('Reviewer reopenIds: SKIPPED '), logs[0]);
        assert.ok(!out.reopenIds.includes('x-3'));
    });

    test('normalizeReviewerVerdict is idempotent', () => {
        const once = normalizeReviewerVerdict(mixedVerdict);
        const twice = normalizeReviewerVerdict(once);
        assert.deepEqual(twice.reopenIds, once.reopenIds);
        assert.deepEqual(twice.reopenReasons, once.reopenReasons);
    });
});

describe('downstream consumers after the verdict boundary', () => {
    function harness() {
        const cmds = [];
        return {
            cmds,
            bdListScoped: async () => [],
            command: async (cmd) => { cmds.push(cmd); return {}; },
        };
    }

    async function reopenThroughGuard(verdict) {
        const h = harness();
        const logs = [];
        const reopened = await applyGuardedReopens({
            entries: reviewerReopenEntries(verdict, ['x-1', 'x-2']),
            bdListScoped: h.bdListScoped, goalMax: 2, goal: 'P2', log: (m) => logs.push(m),
            command: h.command, member: 'm', logPrefix: 'Reviewer reopenIds',
            buildReopenCommand: ({ id }) => ({ cmd: `bd update ${id} --status=open`, label: `Reopen ${id}` }),
        });
        return { reopened, cmds: h.cmds };
    }

    test('foldReplanIds accepts a replanIds id reopened through an object entry and drops one never reopened', async () => {
        const verdict = normalizeReviewerVerdict({
            ...base,
            reopenIds: [{ id: 'x-1', reason: 'Criteria defective.' }],
            replanIds: ['x-1', 'x-2'],
        });
        const { reopened, cmds } = await reopenThroughGuard(verdict);
        assert.deepEqual(cmds, ['bd update x-1 --status=open'], 'never an [object Object] in a bd command');
        const logs = [];
        const accepted = foldReplanIds({
            replanIds: verdict.replanIds, reopenedIds: new Set(reopened),
            replannedThisCycle: new Set(), cycle: 1, log: (m) => logs.push(m),
        });
        assert.deepEqual(accepted, ['x-1']);
        assert.ok(logs.some((l) => l.includes("replanIds: DROPPED 'x-2'")));
    });

    test('a NEEDS-DECISION bead is added to normalized object-entry reopens as an id', () => {
        const verdict = normalizeReviewerVerdict({
            verdict: 'NEEDS-DECISION', notes: 'n', newTasks: [],
            reopenIds: [{ id: 'x-1', reason: 'r' }],
            decision: {
                beadId: 'x-2', question: 'q?',
                options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], recommendation: 'a',
            },
        });
        assert.deepEqual(reviewerReopenEntries(verdict, ['x-1', 'x-2']), ['x-1', 'x-2']);
    });

    test('the prior-verdict prompt render lists ids, never [object Object]', () => {
        const render = (prior) => buildReviewerPrompt({
            beadIds: ['x-1'], acceptanceCriteriaJson: '{}', baseBranch: 'main',
            mergeBaseSha: 'abcdef0123456789abcdef0123456789abcdef01', branch: 'feat/x',
            priorRoundFindings: prior,
        });
        const raw = render(mixedVerdict);
        assert.ok(!raw.includes('[object Object]'), 'raw object entries must not render as [object Object]');
        assert.ok(raw.includes('reopenIds: x-1, x-2'), 'raw object entries render as their ids');
        const normalized = render(normalizeReviewerVerdict(mixedVerdict));
        assert.ok(normalized.includes('reopenIds: x-1, x-2'));
        assert.ok(render(stringVerdict).includes('reopenIds: x-1'), 'bare-string verdicts render as before');
    });

    test('a CHANGES_NEEDED verdict with object reopenIds is not a contract violation', () => {
        assert.equal(isReviewerContractViolation(objectVerdict), false, 'raw verdict, as the dispatch guard sees it');
        assert.equal(isReviewerContractViolation(normalizeReviewerVerdict(objectVerdict)), false, 'normalized verdict');
        assert.equal(isReviewerContractViolation({ ...base, reopenIds: [] }), true, 'the empty verdict still is');
    });
});
