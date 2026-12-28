import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDevelopLoopScenario, withScenarioMarkers, defaultMockCallTool, MOCK_MEMBER_WORK_FOLDER } from './helpers/mock-sprint-harness.mjs';
import { scaledTimeout } from './helpers/scaled-timeout.mjs';

// A whole mock sprint on a fleet server with no provider app: the pull request
// call runs on the member's own credential and fails, and the sprint must keep
// the verdict it computed. Its own file because a bd recording is served once
// per process, and this shares the 'prauthskip' one (same beads flow) with
// mock-sprint-publish-pr-auth-skip-status.test.mjs.

test('no provider app, the member\'s own credential, a 502 on PR create: the sprint keeps its PASS verdict', { timeout: scaledTimeout(180000, { concurrency: 8 }) }, async () => {
    await withScenarioMarkers('prauthskip', async () => {
        const run = await runDevelopLoopScenario('prauthskip', {
            members: ['local'],
            taskSpecs: [{ title: 'Task: PR auth-skip status fixture' }],
            maxCycles: 1,
            callToolFactory: (executeCommand) => {
                const base = defaultMockCallTool({ executeCommand });
                return async (name, args) => {
                    if (name === 'member_detail') {
                        return { content: [{ text: JSON.stringify({ vcsProvider: 'github', folder: MOCK_MEMBER_WORK_FOLDER, vcsCredentials: [{ label: 'github', provider: 'github', scopeUrl: 'https://github.com', expiresAt: null, memberScoped: true }] }) }] };
                    }
                    if (name === 'provision_vcs_auth') return { content: [{ text: '[FAIL] no app' }], structuredContent: { ok: false, reason: 'app_not_configured' } };
                    if (name === 'child_id_allocator') {
                        return { content: [{ text: JSON.stringify(args && args.action === 'allocate' ? { childId: null, token: null } : { confirmed: true, released: true }) }] };
                    }
                    if (name === 'dolt_push_mutex') {
                        return { content: [{ text: JSON.stringify(args && args.action === 'acquire' ? { granted: true, token: 'mock-mutex' } : { released: true }) }] };
                    }
                    return base(name, args);
                };
            },
            prCurlResponseQueue: [{ status: 502, body: { message: 'Bad Gateway' } }],
        });
        assert.ok(!run.error, `should not throw: ${run.error && run.error.message}`);
        assert.equal(run.result.verdict, 'PASS');
        assert.equal(run.result.status, 'success-with-warnings');
        assert.equal(run.result.pushed, true);
        assert.equal(run.result.prSkipped.reason, 'create-failed');
        assert.ok(run.logs.some((l) => /\[Publish PR Skipped\].*HTTP 502: Bad Gateway/.test(l)));
    });
});
