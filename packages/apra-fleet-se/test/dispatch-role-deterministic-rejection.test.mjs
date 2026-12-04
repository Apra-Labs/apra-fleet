import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { AgentDispatchError } from '@apralabs/apra-fleet-workflow';

import { ROLE_POLICIES } from '../fleet-sprint/role-policies.mjs';
import { dispatchRole } from '../fleet-sprint/dispatch-role.mjs';
import { isNonRetryableDispatchError, isAuthDispatchError, DETERMINISTIC_REJECTION_REASONS } from '../fleet-sprint/errors.mjs';
import { ROLE_CALL_OPTS, createRecordingCtx, busyError } from './helpers/dispatch-role-harness.mjs';

// execute_prompt early rejections (dispatched:false) that depend only on the
// request or static member configuration are rejected identically on every
// attempt, so the ladder must stop after the first one.

const REASONS = ['secret_in_prompt', 'invalid_arguments', 'substitution_failed', 'provider_none', 'agent_file_not_found'];
const rejection = (reason) => new AgentDispatchError(
    `[Workflow Error] Agent dispatch failed (${reason}): rejected before dispatch`,
    { details: { reason } },
);
const ROLES = Object.keys(ROLE_CALL_OPTS).filter((r) => ROLE_POLICIES[r]);

describe('deterministic execute_prompt rejection classification', () => {
    test('the exported set is exactly the five reasons', () => {
        assert.deepEqual([...DETERMINISTIC_REJECTION_REASONS].sort(), [...REASONS].sort());
    });
    for (const reason of REASONS) {
        test(`${reason} is non-retryable, keyed on details.reason, and not an auth failure`, () => {
            assert.equal(isNonRetryableDispatchError(rejection(reason)), true);
            assert.equal(isAuthDispatchError(rejection(reason)), false);
            // message text alone never classifies
            assert.equal(isNonRetryableDispatchError(new Error(`failed (${reason})`)), false);
        });
    }
    test('a transient reason stays retryable', () => {
        assert.equal(isNonRetryableDispatchError(busyError()), false);
    });
});

describe('dispatchRole aborts on the first attempt for each rejection reason', () => {
    test('non-aborting ladders are covered too', () => {
        assert.ok(ROLES.includes('reviewer') && ROLES.includes('doer'));
    });
    for (const reason of REASONS) {
        for (const role of ROLES) {
            test(`${role}: ${reason} -> exactly one dispatch`, async () => {
                const { ctx, rec } = createRecordingCtx({ responses: [rejection(reason)] });
                try { await dispatchRole(ctx, role, ROLE_CALL_OPTS[role]); } catch { /* fatal ladders rethrow */ }
                assert.equal(rec.dispatches.length, 1, `${role}/${reason}: expected one attempt`);
                assert.equal(rec.authHeals.length, 0);
            });
        }
    }
});
