import { test, describe } from 'node:test';
import assert from 'node:assert';
import { FleetWorkflow } from '../src/workflow/index.mjs';

// recordPromptTexts(): every agent() attempt is numbered before it is sent,
// the number rides on its activity events, and the raw reply (before any
// parsing) is handed over once the attempt ended, also on a failure.

const MEMBER = 'fleet-dev';
const SCHEMA = { type: 'object', required: ['value'], properties: { value: { type: 'string' } } };

function api(impl) {
    return {
        async executePrompt(payload) { return impl(payload); },
        async executeCommand(payload) { return { content: [{ text: payload.command }], isError: false }; },
    };
}

function recorder() {
    const sent = [];
    const replies = [];
    let n = 0;
    return {
        sent, replies,
        sentInfo: null,
        sent_(info) { sent.push(info); return ++n; },
        get api() {
            return { sent: (info) => this.sent_(info), reply: (k, info) => replies.push({ n: k, ...info }) };
        },
    };
}

function activities(wf) {
    const starts = [];
    const ends = [];
    wf.on('activity:start', (m) => starts.push(m));
    wf.on('activity:end', (m) => ends.push(m));
    return { starts, ends };
}

describe('prompt texts recorder', () => {
    test('without a recorder no activity carries a number', async () => {
        const wf = new FleetWorkflow(api(async () => ({ content: [{ text: 'done' }], usage: { total_tokens: 3 } })));
        const a = activities(wf);
        await wf.agent('do it', { member_name: MEMBER });
        assert.strictEqual(a.starts.length, 1);
        assert.ok(!('textN' in a.starts[0]));
        assert.ok(!('textN' in a.ends[0]));
    });

    test('a recorder that records nothing leaves the events as they were', async () => {
        const wf = new FleetWorkflow(api(async () => ({ content: [{ text: 'done' }], usage: { total_tokens: 3 } })));
        wf.recordPromptTexts({ sent: () => null, reply: () => { throw new Error('not called for null'); } });
        const a = activities(wf);
        assert.strictEqual(await wf.agent('do it', { member_name: MEMBER }), 'done');
        assert.ok(!('textN' in a.starts[0]));
    });

    test('the number is on activity:start, the task is the prompt as sent, the reply is raw', async () => {
        const raw = 'Thinking...\n```json\n{"value": "x"}\n```\ntrailing words';
        const wf = new FleetWorkflow(api(async () => ({ content: [{ text: raw }], usage: { total_tokens: 3, input_tokens: 2, output_tokens: 1 } })));
        const r = recorder();
        wf.recordPromptTexts(r.api);
        const a = activities(wf);
        const out = await wf.agent('the task {{secret.TOKEN}}', { member_name: MEMBER, schema: SCHEMA, agentType: 'doer' });
        assert.deepStrictEqual(out, { value: 'x' });
        assert.strictEqual(a.starts[0].textN, 1);
        assert.strictEqual(a.ends[0].textN, 1);
        assert.strictEqual(r.sent.length, 1);
        assert.ok(r.sent[0].prompt.startsWith('the task {{secret.TOKEN}}'), 'taken before secrets are filled in');
        assert.ok(r.sent[0].prompt.includes('Only provide your response strictly as per this JSON schema'));
        assert.strictEqual(r.sent[0].role, 'doer');
        assert.strictEqual(r.sent[0].resumed, false);
        assert.strictEqual(r.replies.length, 1);
        assert.strictEqual(r.replies[0].n, 1);
        assert.strictEqual(r.replies[0].reply, raw, 'the reply before it was parsed, not the re-serialized fields');
        assert.strictEqual(r.replies[0].problem, null);
    });

    test('a schema repair is a new prompt with a new number', async () => {
        let calls = 0;
        const wf = new FleetWorkflow(api(async () => {
            calls++;
            return { content: [{ text: calls === 1 ? 'no json here' : '{"value": "ok"}' }], usage: { total_tokens: 3 }, structuredContent: { sessionId: 's-1' } };
        }));
        const r = recorder();
        wf.recordPromptTexts(r.api);
        const a = activities(wf);
        await wf.agent('give json', { member_name: MEMBER, schema: SCHEMA });
        assert.deepStrictEqual(a.starts.map((s) => s.textN), [1, 2]);
        assert.deepStrictEqual(r.replies.map((x) => x.n), [1, 2]);
        assert.strictEqual(r.replies[0].reply, 'no json here');
        assert.ok(r.replies[0].problem && r.replies[0].problem.includes('Schema-invalid'), 'an answer that could not be used says why');
        assert.strictEqual(r.sent[1].resumed, true, 'the repair resumes the failed session');
    });

    test('a failed dispatch still ends its prompt, without a reply', async () => {
        const wf = new FleetWorkflow(api(async () => { throw new Error('connection reset'); }));
        const r = recorder();
        wf.recordPromptTexts(r.api);
        await assert.rejects(wf.agent('task', { member_name: MEMBER }));
        assert.strictEqual(r.replies.length, 1);
        assert.strictEqual(r.replies[0].reply, null);
        assert.ok(r.replies[0].problem.includes('connection reset'));
    });

    test('an error answer of the fleet ends the prompt without a reply', async () => {
        const wf = new FleetWorkflow(api(async () => ({ content: [{ text: 'timed out after 600s' }], structuredContent: { isError: true, reason: 'timeout' } })));
        const r = recorder();
        wf.recordPromptTexts(r.api);
        await assert.rejects(wf.agent('task', { member_name: MEMBER, busyWaitMs: 0 }));
        assert.strictEqual(r.replies.length, 1);
        assert.strictEqual(r.replies[0].reply, null);
        assert.ok(r.replies[0].problem.includes('timed out'));
    });

    test('a recorder that throws never reaches the dispatch', async () => {
        const wf = new FleetWorkflow(api(async () => ({ content: [{ text: 'fine' }], usage: { total_tokens: 1 } })));
        wf.recordPromptTexts({ sent: () => { throw new Error('disk full'); }, reply: () => { throw new Error('disk full'); } });
        assert.strictEqual(await wf.agent('task', { member_name: MEMBER }), 'fine');
    });
});
