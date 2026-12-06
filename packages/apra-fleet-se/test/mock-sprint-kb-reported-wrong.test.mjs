import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { runDevelopLoopScenario, withScenarioMarkers, mockCmdResult } from './helpers/mock-sprint-harness.mjs';
import { scaledTimeout } from './helpers/scaled-timeout.mjs';
import { createFakeFleet, buildCallTool, buildOnCommand, REPO_URL, CITED } from './helpers/kb-final-review-mock-fleet.mjs';

// =============================================================================
// A role-reported wrong entry reaches the final review's demotion offer and,
// on a DEMOTE verdict, the existing merge-carried withdrawal path -- the engine
// itself never calls kb_demote or kb_feedback for it.
// =============================================================================

const BIBLE_FILE = '.fleet/kb-canonical.json';
const OTHER = 'src/unrelated-module.ts';
const WRONG_ID = 'ffff6666-kb-reported-wrong-by-the-doer';
const WRONG_REASON = `${OTHER}:7 no longer evicts on write; the entry says it does`;

function setup({ eligible = true } = {}) {
    const fleet = createFakeFleet();
    fleet.seedEntry('maint', {
        id: WRONG_ID, type: 'knowledge', title: 'Writes evict the oldest entry', summary: 'Writes evict the oldest entry',
        source_files: [OTHER], confidence: eligible ? 'CONFIRMED' : 'INFERRED', created_at: '2000-01-01T00:00:00.000Z',
    });
    const observe = buildOnCommand(fleet);
    const onCommand = (ev) => {
        observe(ev);
        if (ev.member_name !== 'maint') return undefined;
        if (/^git rev-parse HEAD\s*$/.test(ev.command)) return mockCmdResult(0, 'b'.repeat(40), '');
        if (/^git diff --name-only \S+\.\.\.\S+\s*$/.test(ev.command)) return mockCmdResult(0, `${CITED}\n`, '');
        if (/^git merge-base HEAD origin\//.test(ev.command)) return mockCmdResult(0, 'a'.repeat(40), '');
        if (/^git log -m --name-only --pretty=format: /.test(ev.command)) return mockCmdResult(0, `${BIBLE_FILE}\n`, '');
        if (/^git rev-list --count /.test(ev.command)) return mockCmdResult(0, '1\n', '');
        return undefined;
    };
    const doerHandler = async ({ opts, tempDir, runCmd }) => {
        const ids = (opts.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/)?.[1] || '').split(',').map((s) => s.trim()).filter(Boolean);
        for (const id of ids) await runCmd(`bd close ${id}`, tempDir);
        fleet.published.add(CITED);
        return { content: [{ text: JSON.stringify({ status: 'VERIFY', closedIds: ids, notes: 'done', kb_wrong: [{ id: WRONG_ID, reason: WRONG_REASON }] }) }] };
    };
    const reviewerHandler = async () => ({ content: [{ text: JSON.stringify({ verdict: 'APPROVED', notes: 'Approved.', reopenIds: [], newTasks: [] }) }] });
    return { fleet, onCommand, doerHandler, reviewerHandler };
}

describe('mock sprint: kb_wrong reaches the final review demotion offer', () => {
    test('an eligible reported entry is offered with its reason; a DEMOTE verdict flows to one withdrawal, never kb_demote or kb_feedback', { timeout: scaledTimeout(240000) }, async () => {
        await withScenarioMarkers('kb reported wrong offered', async () => {
            const { fleet, onCommand, doerHandler, reviewerHandler } = setup();
            const reviewerPrompts = [];
            let finalPrompt = null;
            const finalReviewHandler = async ({ opts }) => {
                finalPrompt = opts.prompt;
                const offered = opts.prompt.includes(`"id": "${WRONG_ID}"`);
                return { content: [{ text: JSON.stringify({
                    verdict: 'PASS', notes: 'All goal beads closed.',
                    ...(offered ? { kb_demotions: [{ id: WRONG_ID, reason: `${OTHER}:7 no longer evicts on write, checked at HEAD`, evidence_files: [OTHER] }], kb_holds: [] } : {}),
                }) }] };
            };
            const r = await runDevelopLoopScenario('kbreportedwrong1', {
                members: ['maint', 'dev'],
                roleMap: { doer: ['dev'], reviewer: ['dev'] },
                beadsIdentity: { maint: { repoRemote: REPO_URL }, dev: { repoRemote: REPO_URL } },
                taskSpecs: [{ title: 'Task: kb reported wrong offered' }],
                doerHandler,
                reviewerHandler: async (ctx) => { reviewerPrompts.push(ctx.opts.prompt); return reviewerHandler(ctx); },
                finalReviewHandler,
                maxCycles: 1,
                callToolFactory: (executeCommand) => buildCallTool(fleet, executeCommand),
                onCommand,
            });
            assert.equal(r.error, null, `sprint error: ${r.error && r.error.message}`);

            // Offered to the FINAL review only, with the reported reason.
            assert.ok(finalPrompt && finalPrompt.includes(`"id": "${WRONG_ID}"`), 'the final reviewer was not offered the reported entry');
            assert.ok(finalPrompt.includes('no longer evicts on write; the entry says it does'), 'the candidate block lacks the reported reason');
            assert.ok(reviewerPrompts.every((p) => !p.includes(`"id": "${WRONG_ID}"`)), 'a round reviewer was offered a demotion candidate');

            // The DEMOTE verdict reaches the withdrawal path.
            const kbEvents = fleet.events.filter((e) => e.type === 'kb');
            const withdrawing = kbEvents.filter((e) => e.tool === 'kb_bible_commit' && Array.isArray(e.args.withdrawals) && e.args.withdrawals.length > 0);
            assert.equal(withdrawing.length, 1, `calls: ${JSON.stringify(kbEvents.map((e) => e.tool))}`);
            assert.deepEqual(withdrawing[0].args.withdrawals.map((w) => w.id), [WRONG_ID]);
            assert.ok(fleet.bible.tombstones.has(WRONG_ID));

            // No kb_demote / kb_feedback from the engine for the reported id.
            assert.equal(kbEvents.filter((e) => e.tool === 'kb_demote' || e.tool === 'kb_feedback').length, 0);
            assert.ok(r.logs.some((l) => /\[kb-usage\] role=doer .*wrong=\[ffff6666-kb-reported-wrong-by-the-doer:/.test(l)));
            assert.ok(r.logs.some((l) => l.includes(`1 offered [${WRONG_ID}], 1 demoted [${WRONG_ID}], 0 held [], 0 with no verdict []`)), 'verdict summary line lists the ids');
        });
    });

    test('an ineligible (INFERRED) reported entry is not offered, and the log names the id and why', { timeout: scaledTimeout(240000) }, async () => {
        await withScenarioMarkers('kb reported wrong ineligible', async () => {
            const { fleet, onCommand, doerHandler, reviewerHandler } = setup({ eligible: false });
            let finalPrompt = null;
            const finalReviewHandler = async ({ opts }) => {
                finalPrompt = opts.prompt;
                return { content: [{ text: JSON.stringify({ verdict: 'PASS', notes: 'All goal beads closed.' }) }] };
            };
            const r = await runDevelopLoopScenario('kbreportedwrong2', {
                members: ['maint', 'dev'],
                roleMap: { doer: ['dev'], reviewer: ['dev'] },
                beadsIdentity: { maint: { repoRemote: REPO_URL }, dev: { repoRemote: REPO_URL } },
                taskSpecs: [{ title: 'Task: kb reported wrong ineligible' }],
                doerHandler, reviewerHandler, finalReviewHandler,
                maxCycles: 1,
                callToolFactory: (executeCommand) => buildCallTool(fleet, executeCommand),
                onCommand,
            });
            assert.equal(r.error, null, `sprint error: ${r.error && r.error.message}`);
            assert.ok(!finalPrompt || !finalPrompt.includes(`"id": "${WRONG_ID}"`), 'an ineligible entry was offered');
            assert.ok(r.logs.some((l) => l.includes(`reported-wrong entry ${WRONG_ID} not offered`)), r.logs.filter((l) => l.includes('kb-work')).join('\n'));
            assert.equal(fleet.events.filter((e) => e.type === 'kb' && (e.tool === 'kb_demote' || e.tool === 'kb_feedback')).length, 0);
        });
    });
});
