import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { FleetWorkflow } from '../src/workflow/index.mjs';

// execute_prompt reports a refused-model fallback (and other dispatch-setup
// warnings) in structuredContent; the workflow must print them to its log,
// where a sprint operator sees them.

function captureStderr(t) {
    const lines = [];
    t.mock.method(console, 'error', (...args) => { lines.push(args.map(String).join(' ')); });
    return lines;
}

describe('agent() logs server-side model fallback and dispatch warnings', () => {
    test('a successful dispatch with modelFallback prints [Agent Model Fallback]', async (t) => {
        const lines = captureStderr(t);
        const wf = new FleetWorkflow({
            async executePrompt() {
                return {
                    content: [{ text: 'done' }],
                    structuredContent: {
                        response: 'done',
                        modelFallback: { requestedModel: 'stale-model', fallbackModel: 'good-model', message: 'Model "stale-model" is not accepted; this dispatch ran on "good-model" instead.' },
                        warnings: ['the project was created on a fallback model'],
                    },
                };
            },
        });
        await wf.agent('do the thing', { member_name: 'fleet-mock', schema: null, busyWaitMs: 0 });
        assert.ok(lines.some(l => l.startsWith("[Agent Model Fallback] member 'fleet-mock':") && l.includes('ran on "good-model"')), lines.join('\n'));
        assert.ok(lines.some(l => l === "[Agent Warning] member 'fleet-mock': the project was created on a fallback model"), lines.join('\n'));
    });

    test('a dispatch without modelFallback prints no fallback line', async (t) => {
        const lines = captureStderr(t);
        const wf = new FleetWorkflow({
            async executePrompt() {
                return { content: [{ text: 'done' }], structuredContent: { response: 'done' } };
            },
        });
        await wf.agent('do the thing', { member_name: 'fleet-mock', schema: null, busyWaitMs: 0 });
        assert.equal(lines.some(l => l.includes('[Agent Model Fallback]') || l.includes('[Agent Warning]')), false);
    });
});
