// A stop while the branch is being published: that phase treats a failed push
// as non-fatal, so the run RETURNS instead of failing with the cancellation.
// Its prompts are ended all the same, before the members can be released.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FleetWorkflow } from '@apralabs/apra-fleet-workflow';
import { main } from '../fleet-sprint/runner.js';
import { setup, teardown, buildMockFleetApi, withScenarioMarkers, uniqueMockBranch, defaultMockCallTool } from './helpers/mock-sprint-harness.mjs';

// The tags name the bd recordings of mock-sprint-happy-path.test.mjs.
async function run(tag, stopInPublish) {
    const { tempDir, epicBead } = await setup(tag);
    try {
        const fleetApi = buildMockFleetApi(tempDir, epicBead, [], []);
        const workflow = new FleetWorkflow(fleetApi, { targetRepo: tempDir });
        workflow.on('activity:start', (meta) => {
            if (stopInPublish && meta.type === 'command' && /publish/i.test(String(meta.phase)) && /git push/.test(meta.command)) workflow.requestStop('test: stop while publishing');
        });
        let ended = 0;
        const result = await workflow.runWithContext({
            target_issue: epicBead.id, members: ['local'], branch: uniqueMockBranch(tag), base_branch: 'main', goal: 'P1/P2', max_cycles: 5,
            callTool: defaultMockCallTool({ executeCommand: fleetApi.executeCommand }),
            endPrompts: async () => { ended += 1; return { endedAt: '', members: [], notEnded: [] }; },
        }, (ctx) => main(ctx));
        return { result, ended };
    } finally {
        await teardown(tempDir);
    }
}

test('mock sprint: a stop during the publish phase still ends the prompts; a sprint that just finishes ends none', { timeout: 110_000 }, async () => {
    await withScenarioMarkers('late stop', async () => {
        const late = await run('run1', true);
        assert.equal(late.result.pushed, false, 'the run returned, without having published');
        assert.equal(late.ended, 1);
        assert.equal((await run('run2', false)).ended, 0);
    });
});
