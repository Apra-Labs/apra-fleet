import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHistory, HISTORY_EVENTS } from '../src/supervisor/history.mjs';
import { defaultRecordFinished } from '../src/supervisor/watchdog.mjs';
import { buildSprintSummary, terminalTotals, runSummaryFromState, runSummaryFromHistoryEvent } from '../src/supervisor/sprint-summary.mjs';

// The api's history-only path: the persisted terminal state, else the FINISHED event.
const historyOnlyRunSummary = (persisted, fin) => runSummaryFromState(persisted) ?? runSummaryFromHistoryEvent(fin);

// A sprint known only from history used to report cost/tokens as null (its
// summary was built from no run state at all), however much its dispatches --
// including failed and timed-out ones, which the engine tallies -- had spent.
// The FINISHED event now records the run's summed totals and the history-only
// summary reads them (or the persisted terminal state's), as numbers.

const terminalState = { status: 'failed', stats: { totalCost: 1.25, totalTokens: 4321, unknownCostCount: 1 }, terminalReason: 'aborted' };

test('terminalTotals reads numbers from a terminal state and tolerates a state without stats', () => {
    assert.deepEqual(terminalTotals(terminalState), { cost: 1.25, tokens: 4321 });
    assert.deepEqual(terminalTotals({ status: 'failed' }), { cost: 0, tokens: 0 });
    assert.equal(terminalTotals(null), null);
});

test('a history-only summary carries the totals instead of null', () => {
    const fromState = buildSprintSummary({ sprintId: 's', live: false, runSummary: historyOnlyRunSummary(terminalState, null), status: 'finished' });
    assert.equal(fromState.cost, 1.25);
    assert.equal(fromState.tokens, 4321);
    const fromEvent = buildSprintSummary({ sprintId: 's', live: false, runSummary: historyOnlyRunSummary(true, { cost: 2, tokens: 99 }), status: 'finished' });
    assert.equal(fromEvent.cost, 2);
    assert.equal(fromEvent.tokens, 99);
    const none = buildSprintSummary({ sprintId: 's', live: false, runSummary: historyOnlyRunSummary(null, { event: 'finished' }), status: 'finished' });
    assert.equal(none.cost, null, 'an older record with no totals stays null');
});

test('the FINISHED history event records the run totals', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hist-totals-'));
    try {
        const history = createHistory({ dataDir: dir });
        await history.start();
        defaultRecordFinished({ sprintId: 'sp1', state: terminalState, logger: { log() {} }, history });
        // history.record() is async and not awaited by defaultRecordFinished: poll.
        const deadline = Date.now() + 10_000;
        let fin;
        while (!(fin = history.forSprint('sp1').find((e) => e.event === HISTORY_EVENTS.FINISHED)) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 20));
        }
        assert.ok(fin, 'FINISHED recorded');
        assert.equal(fin.cost, 1.25);
        assert.equal(fin.tokens, 4321);
    } finally {
        await fsp.rm(dir, { recursive: true, force: true });
    }
});
