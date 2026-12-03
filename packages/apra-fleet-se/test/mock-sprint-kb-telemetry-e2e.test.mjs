import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { runDevelopLoopScenario, withScenarioMarkers, mockCmdResult, withStagedBodies } from './helpers/mock-sprint-harness.mjs';
import { scaledTimeout } from './helpers/scaled-timeout.mjs';
import { createFakeFleet, buildCallTool, buildOnCommand, REPO_URL, CITED } from './helpers/kb-final-review-mock-fleet.mjs';

// =============================================================================
// Engine KB telemetry end to end through the REAL runner: one mock sprint where
// a doer reports kb_used for two entries and kb_wrong for one eligible
// CONFIRMED entry, a reviewer reports kb_used for one, and the final reviewer
// is offered the reported-wrong entry and returns a verdict. Asserts on the run
// log and the rendered PR body, not on internals.
// =============================================================================

const BIBLE_FILE = '.fleet/kb-canonical.json';
const OTHER = 'src/other-module.ts';
const USED_A = 'a1a1a1a1-kb-used-by-the-doer-one';
const USED_B = 'b2b2b2b2-kb-used-by-the-doer-two';
const USED_REVIEWER = 'c3c3c3c3-kb-used-by-the-reviewer';
const WRONG_ID = 'd4d4d4d4-kb-reported-wrong-by-the-doer';
const WRONG_REASON = `${OTHER}:9 now evicts on write; the entry says it never does`;

describe('mock sprint: KB telemetry end to end', () => {
    test('kb-usage lines per dispatch, the reported-wrong entry in the final review block with a verdict line, and the PR body KB usage section', { timeout: scaledTimeout(240000) }, async () => {
        await withScenarioMarkers('kb telemetry e2e', async () => {
            const fleet = createFakeFleet();
            fleet.seedEntry('maint', {
                id: WRONG_ID, type: 'knowledge', title: 'Writes never evict', summary: 'Writes never evict',
                source_files: [OTHER], confidence: 'CONFIRMED', created_at: '2000-01-01T00:00:00.000Z',
            });
            let finalPrompt = null;
            const doerHandler = async ({ opts, tempDir, runCmd }) => {
                const ids = (opts.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/)?.[1] || '').split(',').map((s) => s.trim()).filter(Boolean);
                for (const id of ids) await runCmd(`bd close ${id}`, tempDir);
                fleet.published.add(CITED);
                return { content: [{ text: JSON.stringify({
                    status: 'VERIFY', closedIds: ids, notes: 'done',
                    kb_used: [USED_A, USED_B], kb_wrong: [{ id: WRONG_ID, reason: WRONG_REASON }],
                }) }] };
            };
            const reviewerHandler = async () => ({ content: [{ text: JSON.stringify({
                verdict: 'APPROVED', notes: 'Approved.', reopenIds: [], newTasks: [], kb_used: [USED_REVIEWER],
            }) }] });
            const finalReviewHandler = async ({ opts }) => {
                finalPrompt = opts.prompt;
                const offered = opts.prompt.includes(`"id": "${WRONG_ID}"`);
                return { content: [{ text: JSON.stringify({
                    verdict: 'PASS', notes: 'All goal beads closed.',
                    ...(offered ? { kb_demotions: [], kb_holds: [WRONG_ID] } : {}),
                }) }] };
            };
            const observe = buildOnCommand(fleet);
            const onCommand = (ev) => {
                observe(ev);
                if (/^git rev-list --count /.test(ev.command)) return mockCmdResult(0, '1\n', '');
                if (ev.member_name !== 'maint') return undefined;
                if (/^git rev-parse HEAD\s*$/.test(ev.command)) return mockCmdResult(0, 'b'.repeat(40), '');
                if (/^git diff --name-only \S+\.\.\.\S+\s*$/.test(ev.command)) return mockCmdResult(0, `${CITED}\n`, '');
                if (/^git merge-base HEAD origin\//.test(ev.command)) return mockCmdResult(0, 'a'.repeat(40), '');
                if (/^git log -m --name-only --pretty=format: /.test(ev.command)) return mockCmdResult(0, `${BIBLE_FILE}\n`, '');
                return undefined;
            };

            const r = await runDevelopLoopScenario('kbtelemetrye2e', {
                members: ['maint', 'dev'],
                roleMap: { doer: ['dev'], reviewer: ['dev'] },
                beadsIdentity: { maint: { repoRemote: REPO_URL }, dev: { repoRemote: REPO_URL } },
                taskSpecs: [{ title: 'Task: kb telemetry end to end' }],
                doerHandler, reviewerHandler, finalReviewHandler,
                maxCycles: 1,
                callToolFactory: (executeCommand) => buildCallTool(fleet, executeCommand),
                onCommand,
            });
            assert.equal(r.error, null, `sprint error: ${r.error && r.error.message}`);

            // 1. One [kb-usage] line per doer and reviewer dispatch, with the expected ids.
            const usage = r.logs.filter((l) => /^\[kb-usage\] role=/.test(l));
            const doerLines = usage.filter((l) => l.startsWith('[kb-usage] role=doer '));
            const reviewerLines = usage.filter((l) => l.startsWith('[kb-usage] role=reviewer '));
            assert.equal(doerLines.length, 1, usage.join('\n'));
            assert.match(doerLines[0], new RegExp(`^\\[kb-usage\\] role=doer beads=1 queries=\\d+ used=\\[${USED_A},${USED_B}\\] wrong=\\[${WRONG_ID}:${WRONG_REASON.slice(0, 20).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
            assert.ok(reviewerLines.length >= 1, usage.join('\n'));
            assert.ok(reviewerLines.some((l) => l.includes(`used=[${USED_REVIEWER}] wrong=[]`)), reviewerLines.join('\n'));

            // 2. The final review candidate block carries the reported-wrong id with its reason; the summary line lists the ids.
            assert.ok(finalPrompt && finalPrompt.includes(`"id": "${WRONG_ID}"`), 'the final reviewer was not offered the reported entry');
            assert.ok(finalPrompt.includes('now evicts on write; the entry says it never does'), 'the block lacks the reported reason');
            assert.ok(r.logs.some((l) => l.includes(`1 offered [${WRONG_ID}], 0 demoted [], 1 held [${WRONG_ID}], 0 with no verdict []`)),
                r.logs.filter((l) => l.includes('verdict')).join('\n'));
            assert.equal(fleet.events.filter((e) => e.type === 'kb' && (e.tool === 'kb_demote' || e.tool === 'kb_feedback')).length, 0);

            // 3. The rendered PR body carries the KB usage section: used ids and counts, the wrong id with its reason and verdict.
            const create = withStagedBodies(r.commandLog).find((c) => c.startsWith('curl -sS -X POST') && c.includes('/pulls'));
            assert.ok(create, 'no create-pull-request command was dispatched');
            const body = JSON.parse(create.split('\n').find((l) => l.startsWith('{') && l.includes('"body"'))).body;
            assert.match(body, /### KB usage/);
            assert.ok(body.includes(`${USED_A.slice(0, 8)} x1`) && body.includes(`${USED_B.slice(0, 8)} x1`) && body.includes(`${USED_REVIEWER.slice(0, 8)} x1`), body);
            assert.ok(body.includes(`${WRONG_ID.slice(0, 8)} x1 (offered to the final review: holds)`), body);
            assert.ok(body.includes('now evicts on write; the entry says it never does'), body);
            assert.ok(body.trimEnd().endsWith('-->'), 'the body still ends with the run-history marker');
        });
    });
});
