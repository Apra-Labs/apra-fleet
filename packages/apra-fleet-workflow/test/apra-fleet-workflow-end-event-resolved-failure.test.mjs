import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FleetWorkflow } from '../src/workflow/index.mjs';
import { WorkflowEngine, isFailedResult } from '../src/workflow/engine.mjs';

// A workflow module that RESOLVES with {status:'failed'} or {verdict:'FAIL'}
// must end as a failed run (terminalReason completed_failed) with the result
// still in the payload; a resolved PASS stays success, a thrown error stays
// failed, a CANCELLED error stays cancelled. Reverting the engine.mjs mapping
// makes the first test fail (status would be 'success').
const fixture = (n) => path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', n);

async function endOf(name) {
    const wf = new FleetWorkflow({});
    const engine = new WorkflowEngine(wf);
    let ended;
    wf.on('end', (e) => { ended = e; });
    let thrown = null;
    const origError = console.error;
    console.error = () => {};
    try { await engine.executeFile(fixture(name), {}); } catch (e) { thrown = e; } finally { console.error = origError; }
    return { ended, thrown };
}

test('resolved {status:failed, verdict:FAIL} ends failed/completed_failed and keeps result', async () => {
    const { ended, thrown } = await endOf('test-end-event-resolved-fail.mjs');
    assert.equal(thrown, null);
    assert.equal(ended.status, 'failed');
    assert.equal(ended.terminalReason, 'completed_failed');
    assert.equal(ended.result.verdict, 'FAIL');
    assert.equal(ended.error, undefined);
});

test('control: resolved PASS ends success with result', async () => {
    const { ended } = await endOf('test-end-event-resolved-pass.mjs');
    assert.equal(ended.status, 'success');
    assert.equal(ended.terminalReason, undefined);
    assert.equal(ended.result.verdict, 'PASS');
});

test('control: a thrown error stays failed, a CANCELLED error stays cancelled', async () => {
    const t = await endOf('test-end-event-throw.mjs');
    assert.equal(t.ended.status, 'failed');
    assert.equal(t.ended.result, undefined);
    assert.equal(t.ended.error.message, 'boom');
    const c = await endOf('test-end-event-cancelled.mjs');
    assert.equal(c.ended.status, 'cancelled');
});

test('isFailedResult: only an explicit failed status', () => {
    assert.equal(isFailedResult({ verdict: 'FAIL' }), false, 'the core reads only the generic status field');
    assert.equal(isFailedResult({ status: 'failed' }), true);
    assert.equal(isFailedResult({ verdict: 'PASS' }), false);
    assert.equal(isFailedResult(undefined), false);
    assert.equal(isFailedResult('FAIL'), false);
});
