import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Ajv from 'ajv';
import { buildFinalVerdictPrompt, buildReviewerPrompt, kbPromotionBlock } from '../fleet-sprint/runner.js';
import { finalVerdict } from '../fleet-sprint/contracts.mjs';
import { kbDemotionBlock, kbKnowledgeBlock, vetKbWork } from '../fleet-sprint/kb.mjs';

const check = (cond, msg) => assert.ok(cond, msg);

const CANDIDATES = [
    { id: 'kb-1', title: 'Zone rules use a spatial deadband', summary: 'Not a time debounce.', source_files: ['rules/zone_transit.go'] },
    { id: 'kb-2', title: 'Build needs CC=gcc', summary: 'conda toolchain breaks cgo.', source_files: ['go_server/Makefile'] },
];

const BASE = {
    targetIssues: ['BD-1'],
    branch: 'feat/x',
    baseBranch: 'main', mergeBaseSha: 'abcdef0123456789abcdef0123456789abcdef01',
    goal: 'P1/P2',
    cyclesRun: 2,
    closedCount: 5,
    openAtGoalCount: 0,
    deployFailures: [],
    integFailures: [],
};

// =============================================================================
// apra-fleet-nx7: the Final Review -- the one review that reads the WHOLE diff
// and runs the FULL suite -- received no promotion-candidate block, so it could
// never promote. Observed live 2026-08-10 on feat/zone-transit-engine, whose
// final reviewer reported: "No Knowledge Bank tools were available in this
// session and the dispatch prompt carried no promotion-candidate block, so there
// is nothing to promote." The same sprint's per-round reviewers promoted 3.
//
// Consequence: anything a doer captured in a sprint's LAST round reaches this
// reviewer and nobody else, so late-sprint knowledge was stranded at INFERRED.
// =============================================================================
test('final verdict prompt carries the KB promotion candidates', () => {
    const prompt = buildFinalVerdictPrompt({ ...BASE, kbCandidates: CANDIDATES });
    check(prompt.includes('KNOWLEDGE BANK -- promotion candidates'), 'final prompt must carry the candidate block');
    check(prompt.includes('kb-1') && prompt.includes('kb-2'), 'every candidate id must be nameable by the reviewer');
    check(prompt.includes('kb_promotions'), 'the prompt must name the structured-output field to answer in');
});

test('final verdict prompt omits the block entirely when there is nothing to promote', () => {
    for (const empty of [undefined, []]) {
        const prompt = buildFinalVerdictPrompt({ ...BASE, kbCandidates: empty });
        check(!prompt.includes('KNOWLEDGE BANK'), `no candidates (${JSON.stringify(empty)}) must not render an empty block`);
    }
});

test('the final verdict schema accepts kb_promotions', () => {
    check(finalVerdict.properties.kb_promotions, 'finalVerdict must declare kb_promotions');
    const item = finalVerdict.properties.kb_promotions.items;
    assert.deepEqual(item.required, ['id', 'reason'], 'each promotion must carry its evidence, same shape as the per-round reviewer');
});

// The per-round reviewer and the final reviewer must state the SAME evidence
// bar. If the text is ever duplicated instead of shared, the two can drift to
// different standards -- and that drift is invisible, since both sides keep
// "working", with the only symptom being inconsistent CONFIRMED quality later.
test('both reviewer prompts render the identical promotion block', () => {
    const block = kbPromotionBlock(CANDIDATES).join('\n\n');
    check(block.length > 0, 'the shared helper must render a block for non-empty candidates');
    check(buildFinalVerdictPrompt({ ...BASE, kbCandidates: CANDIDATES }).includes(block), 'final prompt must embed the shared block verbatim');
    check(
        buildReviewerPrompt({
            beadIds: ['BD-1'], acceptanceCriteriaJson: '[]', baseBranch: 'main', mergeBaseSha: 'abcdef0123456789abcdef0123456789abcdef01', branch: 'feat/x', kbCandidates: CANDIDATES,
        }).includes(block),
        'per-round reviewer prompt must embed the same shared block verbatim'
    );
});

// The reviewer role file expects a kb_query in every review, so a candidate
// block must not ban every KB call: only recording a decision through a tool is
// off limits. Reading an offered entry in full is allowed, and the read must
// name an explicit limit (without one a member read carries no content).
test('every candidate block allows reading an entry and forbids only recording through a tool', () => {
    const blocks = [
        ['promotion', kbPromotionBlock(CANDIDATES)],
        ['re-verification', kbPromotionBlock([{ ...CANDIDATES[0], reverify: true, changed_files: [] }])],
        ['demotion', kbDemotionBlock(CANDIDATES)],
    ];
    for (const [name, rendered] of blocks) {
        assert.equal(rendered.length, 1, `${name}: exactly one block`);
        const block = rendered[0];
        check(!/any kb_\* tool/.test(block), `${name}: must not ban every kb_* call`);
        assert.match(block, /Do NOT call a kb_\* tool to (promote|demote)/, `${name}: recording through a tool stays forbidden`);
        check(block.includes('`kb_query`'), `${name}: must name the read tool`);
        check(block.includes('`limit: 5`'), `${name}: must give an explicit limit`);
        check(block.includes('`confidence: ["INFERRED", "UNVERIFIED"]`') && block.includes('`confidence: ["CONFIRMED"]`'), `${name}: must read the unconfirmed tiers and CONFIRMED in separate calls`);
        check(block.includes('disagrees with the one you are judging, check the code'), `${name}: must settle a disagreement against the code`);
        check(block.includes('`kb_wrong`, or in `notes`'), `${name}: must say where a wrong unlisted entry goes`);
        check(block.includes('does not return the entry'), `${name}: must say what to do when the read comes back empty`);
        check(block.includes('Judge only the ids listed below'), `${name}: a read must not add candidates`);
    }
});

test('kbPromotionBlock demands evidence, not plausibility', () => {
    const block = kbPromotionBlock(CANDIDATES).join('\n');
    check(block.includes('independently verified'), 'must require independent verification');
    check(block.includes('Evidence, not plausibility'), 'must state the evidence bar');
    check(block.includes('Never '), 'must forbid blanket promotion');
    check(/return \[\]/.test(block), 'promoting nothing must be an explicitly valid answer');
});

// The final review prompt asks for new findings in `kb_captures` and its policy
// row applies them, so the verdict schema must declare the field. It must stay
// lenient: a malformed capture is refused by the engine and never voids the
// verdict of a whole sprint.
test('the final verdict declares kb_captures, and a malformed capture never invalidates the verdict', () => {
    const validate = new Ajv({ strict: false }).compile({ ...finalVerdict, $id: 'finalVerdict-captures-test' });
    const good = {
        type: 'knowledge',
        title: 'Retry budget is shared by both queues',
        summary: 'The two queues draw on one retry budget.',
        content: 'Both the inbound and the outbound queue decrement the same counter, so a burst on one starves the other.',
        source_files: ['src/queue.ts'],
    };
    check(finalVerdict.properties.kb_captures, 'finalVerdict must declare kb_captures');
    for (const kb_captures of [[], [good], [{ title: 'x' }], ['not an object']]) {
        check(validate({ verdict: 'PASS', notes: 'ok', kb_captures }), JSON.stringify(validate.errors));
    }
    const vetted = vetKbWork('reviewer', { kb_captures: [good, { title: 'x' }, 'not an object'] });
    assert.deepEqual(vetted.captures.map((c) => c.title), [good.title], 'only the complete capture is recorded');
    check(vetted.refused.length >= 1, 'an incomplete capture is refused by the engine, not by the schema');
});

// Without an explicit limit a member's kb_query returns summary rows only, so
// "query it by title to read the full entry" is wrong unless it names one.
test('the knowledge block says a full read needs an explicit limit', () => {
    const [block] = kbKnowledgeBlock([{ id: 'kb-9', title: 'T', summary: 's', confidence: 'CONFIRMED', source_files: ['a.ts'] }]);
    assert.match(block, /explicit `limit`/);
    assert.match(block, /summaries only/);
});

// A CONFIRMED entry was true of the tree it was captured on. Every role file
// must agree with the knowledge block that the code wins, and a role that
// captures must look for duplicates among unconfirmed entries too, which a
// default kb_query hides.
test('role files agree with the knowledge block and dedupe against unconfirmed entries', () => {
    const dir = new URL('../apra-pm/agents/', import.meta.url);
    const flat = (f) => fs.readFileSync(new URL(f, dir), 'utf8').replace(/\s+/g, ' ');
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.md'))) {
        check(!/trust CONFIRMED entries fully/.test(flat(f)), `${f} must not outrank the code with a CONFIRMED entry`);
    }
    for (const f of ['doer.md', 'reviewer.md', 'harvester.md']) {
        check(flat(f).includes('`confidence: ["CONFIRMED", "INFERRED"]`'), `${f} must dedupe against both tiers`);
    }
});
