import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { AgentDispatchError } from '@apralabs/apra-fleet-workflow';

import { dispatchRole, detachedBusyOf } from '../fleet-sprint/dispatch-role.mjs';
import { ROLE_CALL_OPTS, createRecordingCtx, busyError, transportError, DISPATCH_TIMEOUT_S, DISPATCH_INACTIVITY_TIMEOUT_S, INTEG_MAX_TOTAL_S, REGRESSION_TEST_MAX_TOTAL_S } from './helpers/dispatch-role-harness.mjs';

// The fleet server keeps a dispatch running when its MCP caller's session is
// closed (e.g. the client reconnected after the connection dropped mid-call)
// and busy-rejects further dispatches to that member until it ends, naming
// it in structuredContent.detachedDispatch. A ladder must wait for it rather
// than spend its attempts on busy rejections, and -- when it lost track of
// its own running dispatch -- continue that dispatch's session.

const detachedBusy = (sessionId) => new AgentDispatchError(
    '[Workflow Error] Agent dispatch failed (busy): an earlier execute_prompt whose caller disconnected is still running',
    { details: { reason: 'busy', detachedDispatch: { tool: 'execute_prompt', inv: 'inv-1', disconnectedAt: '2026-01-01T00:00:00Z', ...(sessionId ? { sessionId } : {}) } } },
);

describe('dispatch ladder and a member held by a detached dispatch', () => {
    test('detachedBusyOf: only a busy rejection carrying the record', () => {
        assert.ok(detachedBusyOf(detachedBusy('s')));
        assert.equal(detachedBusyOf(busyError()), null);
        assert.equal(detachedBusyOf(transportError()), null);
    });

    test('after losing its own dispatch to a dropped connection, the doer waits (not charged) and resumes that session', async () => {
        const { ctx, rec } = createRecordingCtx({
            responses: [transportError(), detachedBusy('sess-lost'), detachedBusy('sess-lost'), detachedBusy('sess-lost'), 'DONE'],
        });
        const out = await dispatchRole(ctx, 'doer', ROLE_CALL_OPTS.doer);
        assert.equal(out.ok, true, rec.logs.join('\n'));
        const last = rec.dispatches[rec.dispatches.length - 1];
        assert.equal(last.options.resume, 'sess-lost');
        assert.match(last.prompt, /DOER RESUME PROMPT/);
        assert.equal(rec.logs.filter((l) => /caller disconnected/.test(l)).length, 1, 'one wait notice, not one per poll');
        // Busy polls were not charged: the ladder still had its retry left.
        assert.ok(out.attempts <= 2, `attempts=${out.attempts}`);
    });

    test('a detached holder this ladder did not lose is waited out, then its own dispatch re-runs (no foreign resume)', async () => {
        const { ctx, rec } = createRecordingCtx({ responses: [detachedBusy('sess-other'), detachedBusy('sess-other'), 'DONE'] });
        const out = await dispatchRole(ctx, 'doer', ROLE_CALL_OPTS.doer);
        assert.equal(out.ok, true, rec.logs.join('\n'));
        const last = rec.dispatches[rec.dispatches.length - 1];
        assert.notEqual(last.options.resume, 'sess-other');
        assert.match(last.prompt, /DOER PROMPT/);
        assert.equal(out.attempts, 1);
    });

    test('the wait is bounded by the role total budget, then counts as a failed attempt', async () => {
        const { ctx, rec } = createRecordingCtx({
            budgets: { DISPATCH_TIMEOUT_S: 60, DISPATCH_INACTIVITY_TIMEOUT_S, INTEG_MAX_TOTAL_S, REGRESSION_TEST_MAX_TOTAL_S },
            defaultResponse: () => detachedBusy('s'),
        });
        const out = await dispatchRole(ctx, 'doer', ROLE_CALL_OPTS.doer).catch((e) => ({ ok: false, error: e }));
        assert.equal(out.ok, false);
        // 60s budget + one poll = 90s of 30s polls -> 3 polls, then the
        // remaining ladder attempts; never unbounded.
        assert.ok(rec.dispatches.length < 12, `dispatches=${rec.dispatches.length}`);
        assert.ok(rec.logs.some((l) => /still busy with a dispatch whose caller disconnected/.test(l)));
        assert.ok(DISPATCH_TIMEOUT_S > 60);
    });
});
