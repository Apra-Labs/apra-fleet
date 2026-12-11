// Large-input timing pins for the refused-call log summary: a 100k-char
// first line must be summarized fast (the summary masks only a bounded
// window). Nightly lane (test:slow): a regression here can run for seconds
// or minutes. test/permission-heal-refused-command-summary.test.mjs keeps a
// small, fast-failing per-PR version.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeRefusedTarget } from '../../fleet-sprint/member-provisioning.mjs';

test('a long adversarial line is summarized in linear time', () => {
    const lines = [
        'A_'.repeat(50000) + '=',
        'X-' + 'a-'.repeat(50000) + ':',
        '-u ' + 'a'.repeat(100000),
        '--password'.repeat(10000),
        'Token'.repeat(20000) + '=',
    ];
    for (const line of lines) {
        const t0 = Date.now();
        const got = summarizeRefusedTarget(line);
        const ms = Date.now() - t0;
        assert.ok(ms < 1000, `took ${ms}ms on a ${line.length}-char line`);
        assert.ok(got.length < 220 && !/[\r\n]/.test(got), got.slice(0, 240));
    }
});

