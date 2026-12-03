import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { AgentDispatchError } from '@apralabs/apra-fleet-workflow';

import { dispatchRole } from '../fleet-sprint/dispatch-role.mjs';
import { ROLE_CALL_OPTS, createRecordingCtx } from './helpers/dispatch-role-harness.mjs';

// The server busy-rejects a dispatch while another caller's dispatch, whose
// caller disconnected, still runs on the member, and names it in
// details.detachedDispatch. The engine cannot tell whose it is, so it treats
// it like any busy rejection: agent()'s own busy-wait, then its normal
// ladder. It must never adopt, kill or reset under that holder: a busy
// rejection ran nothing, so a retry after it does not reset the checkout.

const detachedBusy = () => new AgentDispatchError(
    '[Workflow Error] Agent dispatch failed (busy): an earlier execute_prompt whose caller disconnected is still running',
    { details: { reason: 'busy', detachedDispatch: { tool: 'execute_prompt', inv: 'inv-1', disconnectedAt: '2026-01-01T00:00:00Z', sessionId: 'sess-foreign' } } },
);

describe('dispatch ladder and a member held by a detached dispatch', () => {
    for (const role of Object.keys(ROLE_CALL_OPTS)) {
        test(`${role}: never resumes, kills or resets under the holder`, async () => {
            const { ctx, rec } = createRecordingCtx({ defaultResponse: () => detachedBusy() });
            try { await dispatchRole(ctx, role, ROLE_CALL_OPTS[role]); } catch { /* degraded or rethrown: not under test */ }
            assert.ok(rec.dispatches.length >= 1);
            for (const d of rec.dispatches) assert.notEqual(d.options.resume, 'sess-foreign');
            assert.deepEqual(rec.kills, [], 'no stale-session kill of the holder');
            const resets = rec.events.filter((e) => e.type === 'bracket-open' && e.options && e.options.resumeOntoRemoteTip);
            assert.equal(resets.length, 0, 'no reset of the member checkout under the holder');
        });
    }
});
