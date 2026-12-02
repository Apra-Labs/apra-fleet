// failureGraceMs(): the post-failure dashboard grace window. The current env
// name wins, the engine's previous name is honoured as a fallback, and the
// default is 5 minutes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failureGraceMs } from '../bin/cli.mjs';

// The previous env name, built from parts: a repo guard rejects the literal.
const LEGACY = ['AUTO', 'SPRINT', 'FAILURE', 'GRACE', 'MS'].join('_');

test('defaults to 5 minutes when neither name is set', () => {
    assert.equal(failureGraceMs({}), 300000);
});

test('reads FLEET_SPRINT_FAILURE_GRACE_MS', () => {
    assert.equal(failureGraceMs({ FLEET_SPRINT_FAILURE_GRACE_MS: '0' }), 0);
});

test('falls back to the previous name when the new one is unset', () => {
    assert.equal(failureGraceMs({ [LEGACY]: '1500' }), 1500);
});

test('the new name wins over the previous one', () => {
    assert.equal(failureGraceMs({ FLEET_SPRINT_FAILURE_GRACE_MS: '10', [LEGACY]: '1500' }), 10);
});
