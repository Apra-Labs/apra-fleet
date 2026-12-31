// =============================================================================
// A doer streak that ends with max_total_time (apra-fleet-lqdz.3/.4/.5):
//
//   * is dispatched exactly once in its round (no identical retry);
//   * when it pushed a commit, the round is followed by a Review over the new
//     tip instead of being skipped (and a round whose tip did not move gets no
//     review);
//   * is re-dispatched once more on the next round with CHANGED input -- an
//     escalated tier and a prompt naming the timeout;
//   * a second timeout on the same bead sets it aside with the typed reason
//     'repeated-timeout', and no further doer dispatch happens for it --
//     unless that timed-out dispatch pushed a commit: work that moves the
//     branch is progress and is never set aside;
//   * the timed-out dispatch's reported usage reaches the run's activity
//     record (what the supervisor's cost/tokens totals sum);
//   * control: a non-timeout dispatch failure keeps its in-round retry.
//
// Reverting the noRetryReasons policy / develop.mjs timeout handling makes the
// exactly-one-dispatch-per-round assertion fail.
// =============================================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDevelopLoopScenario, withScenarioMarkers, MOCK_BRANCH_TIPS } from './helpers/mock-sprint-harness.mjs';
import { REPEATED_TIMEOUT_KIND } from '../fleet-sprint/set-aside.mjs';

const report = (obj) => ({ content: [{ text: JSON.stringify(obj) }] });
const approve = async () => report({ verdict: 'APPROVED', notes: 'Approved.', reopenIds: [], newTasks: [] });
const TIMED_OUT_USAGE = { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, total_tokens: 1500 };
const timeoutFailure = (usage) => ({
    content: [{ text: 'execute_prompt exceeded max_total_s -- the dispatch was stopped.' }],
    structuredContent: { isError: true, reason: 'max_total_time', ...(usage ? { usage } : {}) },
});
const tipA = 'a'.repeat(40);
const tipB = 'b'.repeat(40);

test('(a) a timed-out doer is not retried in its round; its new tip is reviewed; the redo is escalated and names the timeout; a second timeout sets the bead aside', async () => {
    await withScenarioMarkers('doer max_total_time', async () => {
        const doerCalls = [];
        const events = [];
        const activityEnds = [];
        const run = await runDevelopLoopScenario('doer-timeout', {
            members: ['local'],
            taskSpecs: [{ title: 'Task: times out twice', priority: 'P1' }],
            maxCycles: 2,
            beforeSprint: async ({ runCmd: rc, tempDir: td, tasks }) => {
                await rc(`bd update ${tasks[0].id} --set-metadata model=standard`, td);
            },
            onWorkflow: (workflow) => { workflow.on('activity:end', (meta) => activityEnds.push(meta)); },
            doerHandler: async ({ opts }) => {
                doerCalls.push({ model: opts.model, prompt: opts.prompt });
                events.push('doer');
                // The first doer pushed one commit before it ran out of time;
                // the second pushed nothing.
                MOCK_BRANCH_TIPS.set(opts.member_name || '(none)', tipA);
                return timeoutFailure(doerCalls.length === 1 ? TIMED_OUT_USAGE : null);
            },
            reviewerHandler: async () => { events.push('review'); return approve(); },
        });
        MOCK_BRANCH_TIPS.clear();
        const taskId = run.tasks[0].id;

        // Exactly one dispatch per round, then set aside: two doer dispatches in all.
        assert.equal(doerCalls.length, 2, `doer dispatches: ${JSON.stringify(doerCalls.map((c) => c.model))}`);
        // The first round's pushed tip is reviewed before the second round.
        assert.deepEqual(events.slice(0, 3), ['doer', 'review', 'doer'], JSON.stringify(events));
        assert.ok(run.logs.some((l) => /Not retrying within this round \(reason 'max_total_time'/.test(l)), 'the no-retry decision is logged');
        assert.ok(run.logs.some((l) => /every streak failed, but the sprint branch tip moved/.test(l) && l.includes(taskId)), 'the tip-moved review is logged');
        // The redo differs: escalated tier, prompt names the timeout.
        assert.equal(doerCalls[0].model, 'standard');
        assert.equal(doerCalls[1].model, 'premium', 'the redo runs one tier up');
        assert.ok(/RETRY AFTER A TIMEOUT/.test(doerCalls[1].prompt) && /max_total_time/.test(doerCalls[1].prompt), 'the redo prompt names the timeout');
        assert.ok(!/RETRY AFTER A TIMEOUT/.test(doerCalls[0].prompt));
        // The second timeout sets the bead aside with the typed reason.
        const entryLog = run.logs.find((l) => l.includes('Doer repeated-timeout set-aside'));
        assert.ok(entryLog, 'the repeated-timeout set-aside is logged');
        const entry = JSON.parse(entryLog.slice(entryLog.indexOf('Entry: ') + 'Entry: '.length))[taskId];
        assert.equal(entry.kind, REPEATED_TIMEOUT_KIND);
        assert.equal(REPEATED_TIMEOUT_KIND, 'repeated-timeout');
        assert.notEqual(run.finalBeadsById.get(taskId).status, 'closed');
        // The timed-out dispatch's reported usage reaches the activity record.
        const timedOut = activityEnds.filter((m) => m.type === 'agent' && m.success === false && m.usage);
        assert.ok(timedOut.length >= 1, `a failed activity carries its usage: ${JSON.stringify(activityEnds.map((m) => [m.type, m.success, !!m.usage]))}`);
        assert.equal(timedOut[0].usage.total_tokens, 1500);
    });
});

test('(d) a timed-out doer that pushes a commit every time is never set aside', async () => {
    await withScenarioMarkers('doer max_total_time progress', async () => {
        const doerCalls = [];
        const run = await runDevelopLoopScenario('doer-timeout-progress', {
            members: ['local'],
            taskSpecs: [{ title: 'Task: times out with progress', priority: 'P1' }],
            maxCycles: 2,
            doerHandler: async ({ opts }) => {
                doerCalls.push({ prompt: opts.prompt });
                // Every attempt pushes a new commit before it runs out of time.
                MOCK_BRANCH_TIPS.set(opts.member_name || '(none)', String(doerCalls.length).padStart(40, 'c'));
                return timeoutFailure(null);
            },
            reviewerHandler: async () => approve(),
        });
        MOCK_BRANCH_TIPS.clear();
        assert.ok(doerCalls.length >= 2, `the bead is dispatched again: ${doerCalls.length}`);
        assert.ok(!run.logs.some((l) => l.includes('Doer repeated-timeout set-aside')), 'a timeout that moved the branch never sets the bead aside');
        assert.ok(/RETRY AFTER A TIMEOUT/.test(doerCalls[1].prompt), 'the redo still names the timeout');
    });
});

test('(b) a timed-out round whose tip did not move dispatches no review', async () => {
    await withScenarioMarkers('doer max_total_time no tip', async () => {
        const events = [];
        const run = await runDevelopLoopScenario('doer-timeout-notip', {
            members: ['local'],
            taskSpecs: [{ title: 'Task: times out without a commit', priority: 'P1' }],
            maxCycles: 1,
            doerHandler: async () => { events.push('doer'); return timeoutFailure(null); },
            reviewerHandler: async () => { events.push('review'); return approve(); },
        });
        assert.ok(events.includes('doer'));
        assert.ok(!events.includes('review'), `no round review without a moved tip: ${JSON.stringify(events)}`);
        assert.ok(run.logs.some((l) => /skipping Review dispatch/.test(l)));
    });
});

test('(c) control: a non-timeout dispatch failure keeps its in-round retry', async () => {
    await withScenarioMarkers('doer dispatch_failed retry', async () => {
        let calls = 0;
        const run = await runDevelopLoopScenario('doer-dispatchfail', {
            members: ['local'],
            taskSpecs: [{ title: 'Task: generic failure', priority: 'P1' }],
            maxCycles: 1,
            doerHandler: async () => {
                calls++;
                return { content: [{ text: 'dispatch failed' }], structuredContent: { isError: true, reason: 'dispatch_failed' } };
            },
            reviewerHandler: approve,
        });
        assert.ok(calls >= 2, `the generic failure is retried in its round, got ${calls} dispatch(es)`);
        assert.ok(run.logs.some((l) => /Retrying \(attempt 2 of 2\)/.test(l)));
        assert.ok(!run.logs.some((l) => /Not retrying within this round/.test(l)));
    });
});
