// =============================================================================
// apra-fleet-b4g.102.2: a sprint whose deploy failed cannot publish a PASS.
//
// Drives the REAL runner (runSprintCycle -> Final Review -> Publish PR)
// through the mock-sprint harness:
//
//   1. deploy.md present, the deployer fails EVERY cycle, the reviewer
//      APPROVES, 0 open beads, and the Final Review LLM rubber-stamps PASS.
//      The orchestrator must still end the sprint FAIL: status 'failed', the
//      PR title is not [PASS], and the PR body + verdict notes name the deploy
//      failure (cycle and deployer notes).
//   2. deploy.md present, the deploy fails in C1 and succeeds in C2, integ
//      passes: the re-attempt path works and the sprint ends PASS.
//   3. no deploy.md: unchanged -- Deploy and Integ are skipped with the
//      existing log lines and the sprint can PASS.
//
// Scenario 1's final reviewer deliberately returns PASS whatever the evidence
// says: the gate must not depend on the LLM reading "Deploy phase FAILED" in
// its prompt (the harness's default evidence-based mock would FAIL on its own
// and mask a missing gate).
// =============================================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCmd, runDevelopLoopScenario, withScenarioMarkers, withStagedBodies, mockCmdResult, settledShellCallTool } from './helpers/mock-sprint-harness.mjs';
import { TEARDOWN_MISSING_WARNING } from '../fleet-sprint/teardown.mjs';

const DEPLOY_NOTES = 'smoke test could not reach the sandbox instance on port 4100';

const closeAssignedDoer = async ({ opts, tempDir }) => {
    const match = opts.prompt.match(/Assigned bead ids \(comma-separated\):\s*(.+)/);
    const ids = match ? match[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
    for (const id of ids) await runCmd(`bd close ${id}`, tempDir);
    return { content: [{ text: JSON.stringify({ status: 'VERIFY', closedIds: ids, notes: 'Closed all assigned beads.' }) }] };
};

const approvingReviewer = async () => ({
    content: [{ text: JSON.stringify({ verdict: 'APPROVED', notes: 'Looks good.', reopenIds: [], newTasks: [] }) }],
});

const rubberStampPass = async () => ({
    content: [{ text: JSON.stringify({ verdict: 'PASS', notes: 'Rubber-stamp PASS from the final reviewer.' }) }],
});

const findPrCreate = (commandLog) => withStagedBodies(commandLog).find((c) => c.startsWith('curl -sS -X POST') && c.includes('/pulls'));

test('mock sprint: a deploy that fails every cycle can never publish a PASS sprint, and the PR names the failure', async () => {
    await withScenarioMarkers('deployfailverdict', async () => {
        let deployCalls = 0;
        const run = await runDevelopLoopScenario('deployfailverdict', {
            // deploy.md is not on the base branch (only on the sprint branch):
            // one warning that the engine runs no Teardown, at the first deploy.
            onCommand: async ({ command }) => {
                if (command === 'git rev-parse --verify origin/main') return mockCmdResult(0, `${'b'.repeat(40)}\n`, '');
                if (command === `git ls-tree --name-only ${'b'.repeat(40)} -- deploy.md`) return mockCmdResult(0, '', '');
                return undefined;
            },
            members: ['local'],
            taskSpecs: [{ title: 'Task: work that is done but never deployed' }],
            maxCycles: 3,
            withRunbooks: true,
            doerHandler: closeAssignedDoer,
            reviewerHandler: approvingReviewer,
            deployHandler: async () => {
                deployCalls++;
                return { content: [{ text: JSON.stringify({ deployed: false, notes: DEPLOY_NOTES }) }] };
            },
            finalReviewHandler: rubberStampPass,
        });
        assert.ok(!run.error, `scenario must not throw: ${run.error && run.error.message}`);
        assert.equal(run.result.verdict, 'FAIL', `verdict must not be PASS after a failed last-cycle deploy: ${JSON.stringify(run.result)}`);
        assert.equal(run.result.status, 'failed');
        assert.match(run.result.notes, /Deploy FAILED in the last cycle \(C3\)/);
        assert.ok(run.result.notes.includes(DEPLOY_NOTES), `verdict notes must carry the deployer notes: ${run.result.notes}`);

        // Re-attempted every cycle the budget allowed, never integ-tested.
        assert.equal(deployCalls, 3, 'deploy must be re-attempted in each cycle up to maxCycles');
        assert.equal(run.logs.filter((l) => /deploy\.md is not on the base branch origin\/main, so the engine runs no Teardown/.test(l)).length, 1, 'warned once that the engine runs no Teardown');
        assert.equal(run.dispatched.filter((d) => d.agent === 'integ-test-runner').length, 0);
        assert.ok(run.logs.some((l) => /NOT exiting as satisfied/.test(l) && l.includes('C1')), `expected the deploy-blocked exit refusal, logs: ${JSON.stringify(run.logs)}`);
        // From C2 the epic is verify-routed and stays unverified (integ never
        // runs), so the loop ends on maxCycles; the Final Review gate is what
        // turns the rubber-stamp PASS into FAIL.
        assert.ok(run.logs.some((l) => /sprint verdict forced to FAIL \(Final Review returned PASS\)/.test(l) && l.includes('(C3)')),
            `expected the Final Review override log, logs: ${JSON.stringify(run.logs)}`);
        assert.ok(!run.logs.some((l) => /satisfied: 0 open bead\(s\) in scope and last reviewer verdict was APPROVED\. Exiting cycle loop\./.test(l)),
            'the goal-priority "satisfied" exit must never fire while the latest deploy failed');

        const pr = findPrCreate(run.commandLog);
        assert.ok(pr, `a FAIL sprint still publishes its PR, commandLog: ${JSON.stringify(run.commandLog)}`);
        const title = (pr.match(/"title":"([^"]*)"/) || [])[1] || '';
        assert.ok(!title.includes('[PASS]') && /FAIL/.test(title), `PR title must not be [PASS]: ${title}`);
        assert.match(pr, /## Sprint verdict: FAIL/);
        assert.match(pr, /Deploy FAILED in the last cycle \(C3\)/);
        assert.ok(pr.includes(DEPLOY_NOTES), 'PR body must carry the deployer notes');
    });
});

test('mock sprint: the root/target-already-closed exit obeys the same rule -- a failed deploy re-attempts, then ends FAIL', async () => {
    await withScenarioMarkers('deployfailrootclosed', async () => {
        let deployCalls = 0;
        const run = await runDevelopLoopScenario('deployfailrootclosed', {
            members: ['local'],
            taskSpecs: [{ title: 'Task: work whose root closes out-of-band' }],
            maxCycles: 2,
            withRunbooks: true,
            doerHandler: closeAssignedDoer,
            reviewerHandler: approvingReviewer,
            // The deploy fails, but closes the sprint root as a side effect --
            // the condition the root-closed exit fires on.
            deployHandler: async ({ tempDir, epicBead }) => {
                deployCalls++;
                await runCmd(`bd close ${epicBead.id}`, tempDir);
                return { content: [{ text: JSON.stringify({ deployed: false, notes: DEPLOY_NOTES }) }] };
            },
            finalReviewHandler: rubberStampPass,
        });
        assert.ok(!run.error, `scenario must not throw: ${run.error && run.error.message}`);
        assert.equal(run.result.verdict, 'FAIL', JSON.stringify(run.result));
        assert.equal(deployCalls, 2);
        assert.ok(run.logs.some((l) => /every configured sprint root\/target bead is closed, but NOT exiting as satisfied/.test(l) && l.includes('(C1)')),
            `expected the root-closed exit to be refused in C1, logs: ${JSON.stringify(run.logs)}`);
        assert.ok(run.logs.some((l) => /deploy re-attempt budget is exhausted/.test(l) && l.includes('(C2)')));
        assert.ok(!run.logs.some((l) => /every configured sprint root\/target bead is already closed/.test(l)),
            'the unconditional root-closed exit must not fire while the latest deploy failed');
        const pr = findPrCreate(run.commandLog);
        const title = pr ? ((pr.match(/"title":"([^"]*)"/) || [])[1] || '') : '';
        assert.ok(pr && !title.includes('[PASS]'), `PR title must not be [PASS]: ${title}`);
        assert.match(pr, /Deploy FAILED in the last cycle \(C2\)/);
    });
});

// deploy.md on the base branch WITHOUT a Teardown section (git answers only,
// the bd recording is untouched): the sprint must behave exactly as before,
// plus one warning at its start.
const BASE_SHA = 'd'.repeat(40);
const noTeardownBase = async ({ command }) => {
    if (command === 'git rev-parse --verify origin/main') return mockCmdResult(0, `${BASE_SHA}\n`, '');
    if (command === `git ls-tree --name-only ${BASE_SHA} -- deploy.md`) return mockCmdResult(0, 'deploy.md\n', '');
    if (command === `git show ${BASE_SHA}:deploy.md`) return mockCmdResult(0, '# Deploy\n## Deploy\n```\nnpm publish\n```\n## Smoke test\n```\nnpm view x\n```\n', '');
    return undefined;
};

test('mock sprint: a deploy that fails in C1 and succeeds in C2 can still end PASS after integ runs', async () => {
    await withScenarioMarkers('deployretrypass', async () => {
        let deployCalls = 0;
        const run = await runDevelopLoopScenario('deployretrypass', {
            onCommand: noTeardownBase,
            members: ['local'],
            taskSpecs: [{ title: 'Task: work deployed on the second attempt' }],
            maxCycles: 3,
            withRunbooks: true,
            doerHandler: closeAssignedDoer,
            reviewerHandler: approvingReviewer,
            deployHandler: async () => {
                deployCalls++;
                return deployCalls === 1
                    ? { content: [{ text: JSON.stringify({ deployed: false, notes: DEPLOY_NOTES }) }] }
                    : { content: [{ text: JSON.stringify({ deployed: true, notes: 'Deployed on retry.' }) }] };
            },
            // The final reviewer weighs the C1 failure the C2 deploy recovered
            // from and passes; the orchestrator must not override that.
            finalReviewHandler: rubberStampPass,
        });
        assert.ok(!run.error, `scenario must not throw: ${run.error && run.error.message}`);
        assert.equal(run.result.verdict, 'PASS', `expected PASS after a successful re-attempted deploy: ${JSON.stringify(run.result)}`);
        assert.equal(run.result.status, 'success');
        assert.equal(deployCalls, 2);
        assert.ok(run.dispatched.filter((d) => d.agent === 'integ-test-runner').length >= 1, 'integ must run after the successful deploy');
        assert.ok(run.logs.some((l) => /Re-attempting deploy next cycle/.test(l)));
        // No Teardown: one warning at the start, no in-cycle retry, no teardown run.
        assert.equal(run.logs.filter((l) => l.includes(TEARDOWN_MISSING_WARNING)).length, 1, `expected the missing-Teardown warning once: ${JSON.stringify(run.logs.filter((l) => /teardown/i.test(l)))}`);
        assert.ok(!run.logs.some((l) => /runs once more in this cycle/.test(l)));
        assert.ok(!run.result.teardownWarnings && run.result.status === 'success');
        assert.ok(!run.logs.some((l) => /Deploy FAILED in the last cycle/.test(l) && /forced to FAIL/.test(l)));
        const pr = findPrCreate(run.commandLog);
        assert.ok(pr && /"title":"[^"]*PASS[^"]*"/.test(pr), `PR title should carry PASS: ${pr}`);
    });
});

test('mock sprint: a failed deploy.md probe in the last cycle cannot hide an earlier deploy failure -- verdict FAIL', async () => {
    await withScenarioMarkers('deployprobefail', async () => {
        let deployCalls = 0;
        // Duck-typed commandFailurePattern (only .test() is called): fails the
        // deploy.md existence probe once the C1 deployer has run, i.e. from
        // cycle 2 on, while the pre-sprint probes still succeed.
        const failDeployProbeAfterC1 = { test: (cmd) => deployCalls >= 1 && /node -e .*deploy\.md/.test(cmd) };
        const run = await runDevelopLoopScenario('deployprobefail', {
            members: ['local'],
            taskSpecs: [{ title: 'Task: deploy fails then probe fails' }],
            maxCycles: 2,
            withRunbooks: true,
            doerHandler: closeAssignedDoer,
            reviewerHandler: approvingReviewer,
            deployHandler: async () => {
                deployCalls++;
                return { content: [{ text: JSON.stringify({ deployed: false, notes: DEPLOY_NOTES }) }] };
            },
            commandFailurePattern: failDeployProbeAfterC1,
            finalReviewHandler: rubberStampPass,
        });
        assert.ok(!run.error, `scenario must not throw: ${run.error && run.error.message}`);
        assert.equal(deployCalls, 1, 'the deployer is not dispatched in the cycle whose probe failed');
        assert.equal(run.result.verdict, 'FAIL', `verdict must be FAIL, not PASS: ${JSON.stringify(run.result)}`);
        assert.equal(run.result.status, 'failed');
        assert.match(run.result.notes, /Deploy FAILED in the last cycle \(C2\)/);
        assert.match(run.result.notes, /deploy\.md probe failed/);
        assert.ok(run.logs.some((l) => l.includes("Probe for 'deploy.md' failed")), 'the probe error is logged');
    });
});

test('mock sprint: with no deploy.md the sprint is unchanged -- deploy and integ skipped, PASS possible', async () => {
    await withScenarioMarkers('nodeployunchanged', async () => {
        const run = await runDevelopLoopScenario('nodeployunchanged', {
            members: ['local'],
            taskSpecs: [{ title: 'Task: work in a repo with no deploy.md' }],
            maxCycles: 2,
            doerHandler: closeAssignedDoer,
            reviewerHandler: approvingReviewer,
        });
        assert.ok(!run.error, `scenario must not throw: ${run.error && run.error.message}`);
        assert.equal(run.result.verdict, 'PASS', JSON.stringify(run.result));
        assert.equal(run.result.status, 'success');
        assert.equal(run.dispatched.filter((d) => d.agent === 'deployer').length, 0);
        assert.ok(run.logs.some((l) => l.includes('Skipping Deploy Phase (no deploy.md found')));
        assert.ok(run.logs.some((l) => l.includes('Skipping Integration Test Phase (no playbook found')));
        assert.ok(run.logs.some((l) => /satisfied: 0 open bead\(s\) in scope and last reviewer verdict was APPROVED\. Exiting cycle loop\./.test(l)));
        assert.ok(!run.logs.some((l) => /NOT exiting as satisfied|forced to FAIL/.test(l)));
    });
});

// The same scenario with a runnable Teardown in deploy.md on the base branch
// (git answers only; its bd recording is the same run as above): the engine tears down
// right after the failed deploy; that teardown fails, so the deploy is NOT
// retried in the cycle; the next deploy tears down first (an unverified
// teardown is left), and the run ends with the failure as a warning.
test('mock sprint: deploy.md Teardown -- teardown right after a failed deploy, again before the next deploy, after the integration test; a failed one is a warning', async () => {
    await withScenarioMarkers('deploytdfail', async () => {
        const TD_SHA = 'f'.repeat(40);
        const order = [];
        let checks = 0;
        const onCommand = async ({ command }) => {
            if (command === 'git rev-parse --verify origin/main') return mockCmdResult(0, `${TD_SHA}\n`, '');
            if (command === `git ls-tree --name-only ${TD_SHA} -- deploy.md`) return mockCmdResult(0, 'deploy.md\n', '');
            if (command === `git show ${TD_SHA}:deploy.md`) {
                return mockCmdResult(0, '## Deploy\n```\nnpm publish\n```\n## Teardown\n```\nnode scripts/server.mjs stop\n```\nCheck: `node scripts/server.mjs status` prints `stopped`\n', '');
            }
            if (command === 'node scripts/server.mjs stop') { order.push('teardown'); return mockCmdResult(0, '', ''); }
            if (command === 'node scripts/server.mjs status') {
                checks++;
                order.push(checks === 2 ? 'check' : 'check:fail');
                return mockCmdResult(0, checks === 2 ? 'stopped\n' : 'running pid 4242\n', '');
            }
            return undefined;
        };
        let deployCalls = 0;
        const run = await runDevelopLoopScenario('deploytdfail', {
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
                order.push('deploy');
                return deployCalls === 1
                    ? { content: [{ text: JSON.stringify({ deployed: false, notes: DEPLOY_NOTES }) }] }
                    : { content: [{ text: JSON.stringify({ deployed: true, notes: 'Deployed on retry.' }) }] };
            },
            integHandler: async ({ opts, runCmd: rc, tempDir: td }) => {
                order.push('integ');
                // Like the default mock: close what the prompt hands over.
                const m = opts.prompt.match(/verification-closure:\s*([^.]+)\./);
                const ids = m ? m[1].split(',').map((x) => x.trim()).filter(Boolean) : [];
                for (const id of ids) await rc(`bd close ${id} --reason "Verified against the deployed build."`, td);
                return { content: [{ text: JSON.stringify({ featuresClosed: ids.length, issuesCreated: 0, passed: true, bugsFiled: [], summary: 'ok' }) }] };
            },
            finalReviewHandler: rubberStampPass,
        });
        assert.ok(!run.error, `scenario must not throw: ${run.error && run.error.message}`);
        assert.deepEqual(order, [
            'deploy', 'teardown', 'check:fail', // C1: failed deploy -> teardown at once; it fails
            'teardown', 'check', 'deploy', 'integ', // C2: unverified -> teardown before the deploy
            'teardown', 'check:fail', // C2: after the integration test; the one failure still open at the end
        ], `order: ${JSON.stringify(order)}`);
        assert.ok(run.logs.some((l) => /not retried in this cycle because the teardown did not pass/.test(l)));
        assert.ok(!run.logs.some((l) => l.includes(TEARDOWN_MISSING_WARNING)));
        assert.equal(run.result.verdict, 'PASS');
        assert.equal(run.result.status, 'success-with-warnings', JSON.stringify(run.result));
        assert.equal(run.result.teardownWarnings.length, 1);
        assert.match(run.result.teardownWarnings[0], /Teardown FAILED on local/);
        assert.match(run.result.teardownWarnings[0], /printed no 'stopped'/);
        assert.ok(run.result.warnings.some((w) => /Teardown FAILED on local/.test(w)), JSON.stringify(run.result.warnings));
        const pr = findPrCreate(run.commandLog);
        assert.ok(pr && /Teardown warning: Teardown FAILED on local/.test(pr), `the PR body names the failed teardown: ${pr}`);
        assert.match(run.result.teardownWarnings[0], /running pid 4242/, 'the sprint result keeps the check output');
        assert.ok(!/running pid 4242/.test(pr), `the PR body holds no command output: ${pr}`);
    });
});

// End rule: with a Teardown that passes, a failed deploy with nothing left to
// develop runs once more in the same cycle; when that fails too the sprint
// ends at once as not passed, naming the deploy failure, and the branch keeps
// its work (nothing reverted or deleted).
test('mock sprint: a deploy that fails twice in one cycle with nothing left to develop ends the sprint as not passed, naming the deploy failure', async () => {
    await withScenarioMarkers('deploytwicefail', async () => {
        const TD_SHA = 'a'.repeat(40);
        const order = [];
        const onCommand = async ({ command }) => {
            if (command === 'git rev-parse --verify origin/main') return mockCmdResult(0, `${TD_SHA}\n`, '');
            if (command === `git ls-tree --name-only ${TD_SHA} -- deploy.md`) return mockCmdResult(0, 'deploy.md\n', '');
            if (command === `git show ${TD_SHA}:deploy.md`) {
                return mockCmdResult(0, '## Deploy\n```\nnpm publish\n```\n## Teardown\n```\nnode scripts/server.mjs stop\n```\nCheck: `node scripts/server.mjs status` prints `stopped`\n', '');
            }
            if (command === 'node scripts/server.mjs stop') { order.push('teardown'); return mockCmdResult(0, '', ''); }
            if (command === 'node scripts/server.mjs status') return mockCmdResult(0, 'stopped\n', '');
            return undefined;
        };
        let deployCalls = 0;
        const run = await runDevelopLoopScenario('deploytwicefail', {
            onCommand,
            callToolFactory: settledShellCallTool(),
            members: ['local'],
            taskSpecs: [{ title: 'Task: work that is done but cannot be deployed' }],
            maxCycles: 3,
            withRunbooks: true,
            doerHandler: closeAssignedDoer,
            reviewerHandler: approvingReviewer,
            deployHandler: async () => {
                deployCalls++;
                order.push('deploy');
                return { content: [{ text: JSON.stringify({ deployed: false, notes: DEPLOY_NOTES }) }] };
            },
            finalReviewHandler: rubberStampPass,
        });
        assert.ok(!run.error, `ends, does not crash: ${run.error && run.error.message}`);
        assert.equal(deployCalls, 2, 'the attempt and one retry, both in cycle 1');
        assert.deepEqual(order, ['deploy', 'teardown', 'deploy', 'teardown'], JSON.stringify(order));
        assert.ok(run.logs.some((l) => /Cycle 1: ending the sprint as not passed -- the deploy failed twice in cycle 1/.test(l) && l.includes(DEPLOY_NOTES)),
            JSON.stringify(run.logs.filter((l) => /ending the sprint/.test(l))));
        assert.ok(!run.dispatched.some((d) => d.agent === 'integ-test-runner'), 'no integration test against a failed deploy');
        assert.equal(run.result.verdict, 'FAIL');
        assert.equal(run.result.status, 'failed', 'not passed: neither success-with-warnings nor a crash');
        assert.match(run.result.notes, /Deploy FAILED in the last cycle \(C1\)/);
        assert.ok(run.result.notes.includes(DEPLOY_NOTES));
        // The work stays on its branch: no reset, revert or branch deletion.
        assert.ok(!run.commandLog.some((c) => /git (reset|revert)\b|push\b.*(--delete|:refs\/heads)|branch -D/.test(c)), 'nothing is reverted or deleted');
        assert.ok(findPrCreate(run.commandLog), 'the finish phases still publish the branch');
    });
});
