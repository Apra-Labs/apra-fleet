// A stop between a deploy and its teardown: the run unwinds, the sprint's
// prompts are ended, and deploy.md's Teardown runs through the fleet client
// directly (agent()/command() reject after a stop) before main() hands back
// -- i.e. before the engine writes the end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FleetWorkflow } from '@apralabs/apra-fleet-workflow';
import { main } from '../fleet-sprint/runner.js';
import { setup, teardown, buildMockFleetApi, withScenarioMarkers, uniqueMockBranch, defaultMockCallTool, mockCmdResult } from './helpers/mock-sprint-harness.mjs';

const SHA = 'c'.repeat(40);
const DEPLOY_MD = '## Deploy\n```\nnpm start\n```\n## Teardown\n```\nnode scripts/server.mjs stop\n```\nCheck: `node scripts/server.mjs status` prints `stopped`\n';

test('mock sprint: a stop after the deploy tears down through the direct client, after the prompts end and before main() returns', { timeout: 110_000 }, async () => {
    await withScenarioMarkers('stop teardown', async () => {
        // The tag names the bd recordings of mock-sprint-happy-path.test.mjs.
        const { tempDir, epicBead } = await setup('run1');
        const events = [];
        try {
            let workflow = null;
            const fleetApi = buildMockFleetApi(tempDir, epicBead, [], [], {
                onCommand: async ({ command }) => {
                    if (command === 'git rev-parse --verify origin/main') return mockCmdResult(0, `${SHA}\n`, '');
                    if (command === `git ls-tree --name-only ${SHA} -- deploy.md`) return mockCmdResult(0, 'deploy.md\n', '');
                    if (command === `git show ${SHA}:deploy.md`) return mockCmdResult(0, DEPLOY_MD, '');
                    if (/node scripts\/server\.mjs/.test(command)) events.push(`workflow command: ${command}`);
                    return undefined;
                },
                deployHandler: async () => { events.push('deploy'); return { content: [{ text: JSON.stringify({ deployed: true, notes: 'Up.' }) }] }; },
                integHandler: async () => {
                    events.push('integ (stop requested)');
                    workflow.requestStop('test: stop after the deploy');
                    return { content: [{ text: JSON.stringify({ featuresClosed: 0, issuesCreated: 0, passed: true, bugsFiled: [], summary: 'ok' }) }] };
                },
            });
            workflow = new FleetWorkflow(fleetApi, { targetRepo: tempDir });
            const base = defaultMockCallTool({ executeCommand: fleetApi.executeCommand });
            const callTool = async (name, toolArgs) => {
                const cmd = toolArgs && toolArgs.command;
                if (name === 'execute_command' && /node scripts\/server\.mjs/.test(String(cmd))) {
                    events.push(`direct: ${cmd}`);
                    return mockCmdResult(0, /status/.test(cmd) ? 'stopped\n' : '', '');
                }
                if (name === 'member_detail') return { content: [{ text: JSON.stringify({ vcsProvider: 'github', folder: '/mock-member/work', os: 'linux', shell: 'bash' }) }] };
                return base(name, toolArgs);
            };
            let threw = null;
            try {
                await workflow.runWithContext({
                    target_issue: epicBead.id, members: ['local'], branch: uniqueMockBranch('run1'), base_branch: 'main', goal: 'P1/P2', max_cycles: 5,
                    callTool,
                    endPrompts: async () => { events.push('prompts ended'); return { endedAt: '', members: [], notEnded: [] }; },
                }, (ctx) => main(ctx));
            } catch (err) { threw = err; }
            events.push('main returned');
            assert.ok(events.includes('deploy'), JSON.stringify(events));
            const i = (e) => events.indexOf(e);
            assert.ok(i('prompts ended') > i('integ (stop requested)'), JSON.stringify(events));
            assert.ok(i('direct: node scripts/server.mjs stop') > i('prompts ended'), `teardown after the prompts end: ${JSON.stringify(events)}`);
            assert.ok(i('direct: node scripts/server.mjs status') > i('direct: node scripts/server.mjs stop'));
            assert.ok(i('main returned') > i('direct: node scripts/server.mjs status'), 'before the end is written');
            assert.ok(!events.some((e) => e.startsWith('workflow command: node scripts/server.mjs')), `no workflow command() after the stop: ${JSON.stringify(events)} ${threw ? threw.message : ''}`);
        } finally {
            await teardown(tempDir);
        }
    });
});
