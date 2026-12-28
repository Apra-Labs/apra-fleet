// A deployer that gives no report (an outage, a timeout) is no failed deploy:
// with a Teardown that passes the deploy is neither run again in the cycle nor
// does it end the sprint; the next cycle deploys. Its bd recording is the one
// of the 'deployretrypass' scenario of mock-sprint-deploy-failure-verdict.test.mjs
// (a recording is replayed once per process, so this test has its own file).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCmd, runDevelopLoopScenario, withScenarioMarkers, mockCmdResult, settledShellCallTool } from './helpers/mock-sprint-harness.mjs';

const report = (o) => ({ content: [{ text: JSON.stringify(o) }] });
const closeAssignedDoer = async ({ opts, tempDir }) => {
    const match = opts.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
    const ids = match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
    for (const id of ids) await runCmd(`bd close ${id}`, tempDir);
    return report({ status: 'VERIFY', closedIds: ids, notes: 'Closed all assigned beads.' });
};
const approvingReviewer = async () => report({ verdict: 'APPROVED', notes: 'Looks good.', reopenIds: [], newTasks: [] });
const rubberStampPass = async () => report({ verdict: 'PASS', notes: 'Rubber-stamp PASS from the final reviewer.' });

test('mock sprint: a deploy dispatch without a report is left to the next cycle, not retried at once and not a repeated failure', async () => {
    await withScenarioMarkers('deployretrypass', async () => {
        const TD_SHA = 'e'.repeat(40);
        const onCommand = async ({ command }) => {
            if (command === 'git rev-parse --verify origin/main') return mockCmdResult(0, `${TD_SHA}\n`, '');
            if (command === `git ls-tree --name-only ${TD_SHA} -- deploy.md`) return mockCmdResult(0, 'deploy.md\n', '');
            if (command === `git show ${TD_SHA}:deploy.md`) return mockCmdResult(0, '## Deploy\n```\nnpm publish\n```\n## Teardown\n```\nnode scripts/server.mjs stop\n```\nCheck: `node scripts/server.mjs status` prints `stopped`\n', '');
            if (command === 'node scripts/server.mjs stop') return mockCmdResult(0, '', '');
            if (command === 'node scripts/server.mjs status') return mockCmdResult(0, 'stopped\n', '');
            return undefined;
        };
        let deployCalls = 0;
        let finalPrompt = '';
        const run = await runDevelopLoopScenario('deployretrypass', {
            onCommand,
            callToolFactory: settledShellCallTool(),
            members: ['local'],
            taskSpecs: [{ title: 'Task: work deployed on the second attempt' }],
            maxCycles: 3,
            withRunbooks: true,
            doerHandler: closeAssignedDoer,
            reviewerHandler: approvingReviewer,
            deployHandler: async () => {
                deployCalls++;
                return deployCalls === 1
                    ? { content: [{ text: 'inactivity timeout' }], structuredContent: { isError: true, reason: 'timeout' } }
                    : { content: [{ text: JSON.stringify({ deployed: true, notes: 'Deployed.' }) }] };
            },
            finalReviewHandler: async (ctx) => { finalPrompt = ctx.opts.prompt; return rubberStampPass(ctx); },
        });
        assert.ok(!run.error, `scenario must not throw: ${run.error && run.error.message}`);
        assert.equal(deployCalls, 2);
        assert.ok(!run.logs.some((l) => /runs once more in this cycle/.test(l)), 'no retry in the same cycle');
        assert.ok(run.logs.some((l) => /could not be shown to have ended.*is kept for the next sprint/.test(l)), 'the deployer may still work: the record stays');
        assert.equal(run.result.verdict, 'PASS', JSON.stringify(run.result));
        assert.match(finalPrompt, /C1: .*deploy: no result \(the deployer gave no report/);
        assert.match(finalPrompt, /C1: .*teardown after the failed deploy on local: passed/, 'not labelled as after an integration test that never ran');
        assert.match(finalPrompt, /C2: .*teardown after integration test on local: passed/);
    });
});
