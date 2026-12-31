import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runCmd, runDevelopLoopScenario, withScenarioMarkers, mockCmdResult, settledShellCallTool } from './helpers/mock-sprint-harness.mjs';
import { createInstanceRecords, repoKeyOf } from '../fleet-sprint/teardown.mjs';

const check = (cond, msg) => assert.ok(cond, msg);

// =============================================================================
// apra-fleet-4bg.1: verify the apra-fleet-4bg fix landed in commit 64dc5953 --
// the IntegTest phase (runner.js, ~line 7982) now logs a one-line PASSED
// summary on EVERY passed:true cycle (successful or no-op), not only on
// FAILED/infra-inconclusive cycles. Before the fix, a passed:true integResult
// produced ZERO Integ Test log output, making a silent contract violation
// (an agent that never touched its scope but still reported passed:true)
// indistinguishable from a genuinely clean cycle.
//
// This suite drives all three integResult branches through the same mock-
// sprint harness used by mock-sprint-integ-infra-dispatch-failure.test.mjs so
// the PASSED-branch assertion sits next to (and never regresses) the
// pre-existing FAILED/INCONCLUSIVE branches.
// =============================================================================

const closeAssignedDoer = async ({ opts, tempDir: td }) => {
    const match = opts.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
    const ids = match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
    const closedIds = [];
    for (const id of ids) {
        await runCmd(`bd close ${id}`, td);
        closedIds.push(id);
    }
    return { content: [{ text: JSON.stringify({ status: 'VERIFY', closedIds, notes: 'Closed assigned beads.' }) }] };
};

const approveReviewer = async () => ({
    content: [{ text: JSON.stringify({ verdict: 'APPROVED', notes: 'Approved.', reopenIds: [], newTasks: [] }) }],
});

// deploy.md on the base branch, as the engine reads it at sprint start (git
// commands are answered here, never by bd, so the bd recording is unchanged):
// an untagged Teardown block runs in any shell (the mock member is linux).
const BASE_SHA = 'e'.repeat(40);
// The base commit an earlier (crashed) sprint recorded, and deploy.md there.
const EARLIER_SHA = 'f'.repeat(40);
const EARLIER_DEPLOY_MD = '# Deploy\n## Teardown\n```\nnode scripts/old-stop.mjs\n```\nCheck: `node scripts/old-status.mjs`\n';
// The harness's mocked `git remote get-url origin` answer.
const REPO_KEY = repoKeyOf('https://github.com/mock-org/mock-repo.git');

const BASE_DEPLOY_MD = '# Deploy\n## Deploy\n```\nnode scripts/server.mjs start\n```\n## Teardown\n```\nnode scripts/server.mjs stop\n```\nCheck: `node scripts/server.mjs status` prints `stopped`\n';

test('mock sprint: a passed:true integ cycle emits exactly one PASSED summary log line naming cycle, features closed, and bugs filed', async () => {
    // One ordered record of deploy, integ and teardown steps (deploy.md
    // Teardown run by the engine, per cycle, after the integration test).
    const order = [];
    // A crashed earlier sprint of this repository left its instance record
    // for this member: the engine tears that instance down first, with
    // deploy.md re-read at the record's base commit. A record of ANOTHER
    // repository on the same member is never touched. Both are seeded in
    // this scenario's own record dir (never the data dir every test process
    // shares), made by the harness before onWorkflow runs.
    let recordDir = null;
    const onWorkflow = async () => {
        recordDir = process.env.APRA_FLEET_SPRINT_INSTANCE_DIR;
        const records = createInstanceRecords({ dir: recordDir });
        records.write('local', REPO_KEY, { sprintId: 'sprint-earlier', pid: 999999, baseSha: EARLIER_SHA });
        records.write('local', repoKeyOf('https://github.com/mock-org/other-repo.git'), { sprintId: 'sprint-other-repo', pid: 999999, baseSha: EARLIER_SHA });
    };
    // The branch already carries a commit from an earlier (relaunched) run:
    // it is not cycle 1's work. Cycle 1 adds one.
    let gitLogs = 0;
    const onCommand = async ({ command }) => {
        if (command.startsWith('git log --format=%h%x09%s')) {
            gitLogs++;
            return mockCmdResult(0, gitLogs === 1 ? 'aaa1111\told work of an earlier run\n' : 'bbb2222\tcycle one work\naaa1111\told work of an earlier run\n', '');
        }
        if (command === `git merge-base --is-ancestor ${EARLIER_SHA} origin/main`) return mockCmdResult(0, '', '');
        if (command === `git ls-tree --name-only ${EARLIER_SHA} -- deploy.md`) return mockCmdResult(0, 'deploy.md\n', '');
        if (command === `git show ${EARLIER_SHA}:deploy.md`) return mockCmdResult(0, EARLIER_DEPLOY_MD, '');
        if (command === 'node scripts/old-stop.mjs') { order.push('earlier-teardown'); return mockCmdResult(0, '', ''); }
        if (command === 'node scripts/old-status.mjs') { order.push('earlier-check'); return mockCmdResult(0, '', ''); }
        if (command === 'git rev-parse --verify origin/main') return mockCmdResult(0, `${BASE_SHA}\n`, '');
        if (command === `git ls-tree --name-only ${BASE_SHA} -- deploy.md`) return mockCmdResult(0, 'deploy.md\n', '');
        if (command === `git show ${BASE_SHA}:deploy.md`) return mockCmdResult(0, BASE_DEPLOY_MD, '');
        if (command === 'node scripts/server.mjs stop') { order.push('teardown'); return mockCmdResult(0, '', ''); }
        // The status command exits non-zero once the server is gone: with an
        // expected text the text decides, through the real command() path.
        if (command === 'node scripts/server.mjs status') { order.push('check'); return mockCmdResult(7, 'stopped\n', 'not running\n'); }
        return undefined;
    };
    let finalReviewPrompt = null;
    await withScenarioMarkers('integpass', async () => {
        const result = await runDevelopLoopScenario('integpass', {
            members: ['local'],
            taskSpecs: [{ title: 'Task: integ passed-summary scenario work' }],
            maxCycles: 1,
            withRunbooks: true,
            onWorkflow,
            // The engine runs a Teardown only for a settled shell.
            callToolFactory: settledShellCallTool(),
            doerHandler: closeAssignedDoer,
            reviewerHandler: approveReviewer,
            onCommand,
            deployHandler: async ({ opts }) => {
                order.push('deploy');
                check(/sprint engine itself runs deploy\.md's Teardown/.test(opts.prompt), `deploy prompt must say the engine tears down: ${opts.prompt}`);
                check(!/Tear down what you started only if the deploy itself fails/.test(opts.prompt), 'deploy prompt must not ask the deployer to tear down');
                return { content: [{ text: JSON.stringify({ deployed: true, notes: 'Deployed.' }) }] };
            },
            finalReviewHandler: async ({ opts }) => {
                finalReviewPrompt = opts.prompt;
                return { content: [{ text: JSON.stringify({ verdict: 'PASS', notes: 'ok' }) }] };
            },
            integHandler: async ({ opts }) => {
                order.push('integ');
                check(!/tear it down before you return/.test(opts.prompt), `integ prompt must not ask the runner to tear down: ${opts.prompt}`);
                // A well-formed, successful (no-op is equally valid) verdict --
                // NOT an infra failure -- exercising the `passed === true` else
                // branch at runner.js ~line 7986.
                return { content: [{ text: JSON.stringify({ featuresClosed: 2, issuesCreated: 1, passed: true, bugsFiled: [], summary: 'All suites passed; 2 features verified.' }) }] };
            },
        });

        check(!result.error, `Scenario should not throw on a passed:true integ cycle: ${result.error ? result.error.message : ''}`);

        const passedLines = result.logs.filter((m) => m.includes('Integration tests PASSED this cycle'));
        check(
            passedLines.length === 1,
            `Expected exactly one PASSED summary log line for the cycle, got ${passedLines.length}: ${JSON.stringify(result.logs)}`
        );
        const [passedLine] = passedLines;
        check(passedLine.includes('(C1)'), `Expected the PASSED summary to name the cycle tag (C1), got: ${passedLine}`);
        check(passedLine.includes('2 feature(s) closed'), `Expected the PASSED summary to report the feature-closed count, got: ${passedLine}`);
        check(passedLine.includes('1 bug(s) filed'), `Expected the PASSED summary to report the bug-filed count, got: ${passedLine}`);
        check(passedLine.includes('All suites passed; 2 features verified.'), `Expected the PASSED summary to include integResult.summary, got: ${passedLine}`);

        check(
            !result.logs.some((m) => m.includes('Integration tests FAILED this cycle')),
            `A passed:true cycle must never also log a FAILED line, logs: ${JSON.stringify(result.logs)}`
        );
        check(
            !result.logs.some((m) => m.includes('Integration tests INCONCLUSIVE this cycle')),
            `A passed:true cycle must never also log an INCONCLUSIVE line, logs: ${JSON.stringify(result.logs)}`
        );

        // deploy -> integration test -> teardown (commands, then the check);
        // never a teardown between deploy and test.
        assert.deepEqual(order, ['earlier-teardown', 'earlier-check', 'deploy', 'integ', 'teardown', 'check'], `per-cycle order: ${JSON.stringify(order)}`);
        check(/an instance recorded by sprint sprint-earlier was found on local: teardown passed/.test(finalReviewPrompt || ''), `the final review names the earlier instance: ${finalReviewPrompt}`);
        check(result.logs.some((m) => m.includes(`deploy.md's Teardown read at ${BASE_SHA}`)), 'the base Teardown is read at the base commit');
        check(result.logs.some((m) => /Teardown passed on local/.test(m)), `the verified teardown is logged: ${JSON.stringify(result.logs.filter((m) => /teardown/i.test(m)))}`);
        check(!result.result || !result.result.teardownWarnings, 'a verified teardown is no warning');
        // Records live in the scenario's own dir: the other repository's stays,
        // this sprint's and the earlier one's are gone, the shared data dir
        // holds none.
        const left = fs.readdirSync(recordDir);
        check(left.length === 1, `only the other repository's record is left: ${JSON.stringify(left)}`);
        check(createInstanceRecords({ dir: recordDir }).list('local', repoKeyOf('https://github.com/mock-org/other-repo.git')).length === 1, 'the other repository\'s record is untouched');
        check(!fs.existsSync(path.join(process.env.APRA_FLEET_DATA_DIR, 'sprint-instances')), 'no record is written to the data dir every test process shares');
        check(/bbb2222 "cycle one work"/.test(finalReviewPrompt || '') && !/aaa1111/.test(finalReviewPrompt || ''), `cycle 1 lists only its own commits: ${finalReviewPrompt}`);
        check(/integration test: passed/.test(finalReviewPrompt || ''), 'the integration test is in the per-cycle record');
        check(finalReviewPrompt && /Per-cycle record/.test(finalReviewPrompt) && /teardown after integration test on local: passed/.test(finalReviewPrompt),
            `the final review sees the per-cycle record: ${finalReviewPrompt}`);
    });
});
