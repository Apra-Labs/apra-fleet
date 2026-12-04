import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sprintExitCode } from '../bin/cli.mjs';

// The CLI exits non-zero when the sprint workflow RESOLVES with a failed
// outcome (same test as the engine's completed_failed terminal state).
test('a resolved FAIL verdict or failed status exits 1', () => {
    assert.equal(sprintExitCode({ verdict: 'FAIL' }), 1);
    assert.equal(sprintExitCode({ status: 'failed', verdict: 'FAIL' }), 1);
});
test('control: a resolved PASS, or no result, exits 0', () => {
    assert.equal(sprintExitCode({ status: 'success', verdict: 'PASS' }), 0);
    assert.equal(sprintExitCode(undefined), 0);
});
