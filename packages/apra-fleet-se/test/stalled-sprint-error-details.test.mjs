import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StalledSprintError } from '../fleet-sprint/errors.mjs';

test('StalledSprintError keeps every diagnostic a throw site passes', () => {
    const waited = [{ id: 'b-3', reason: 'waiting' }];
    const e = new StalledSprintError('stalled', {
        staleCycles: 3, deferredIds: ['b-1'], reopenCounts: { 'b-2': 4 }, verifyEverIds: ['b-2'], waited,
        lastReview: { verdict: 'CHANGES_NEEDED' }, openAtGoalIds: undefined, addedLater: 1,
        cause: new Error('why'), details: { where: 'cycle' },
    });
    assert.deepEqual(e.details.deferredIds, ['b-1']);
    assert.deepEqual(e.details.reopenCounts, { 'b-2': 4 });
    assert.deepEqual(e.details.verifyEverIds, ['b-2']);
    assert.deepEqual(e.details.waited, waited);
    assert.equal(e.details.addedLater, 1);
    assert.equal(e.details.staleCycles, 3);
    assert.equal(e.details.where, 'cycle');
    assert.equal(e.cause.message, 'why');
    for (const k of ['openAtGoalIds', 'cause', 'details']) assert.ok(!(k in e.details), `${k} must not be in details`);
});
