// The parts of a stop that need no sprint process: which runs count as
// stopped, the release step, and what the dashboard buttons show and do.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';

import { releaseRunMembers, finishFailedSprint } from '../bin/cli.mjs';
import { settleStoppedRun, endSprintPrompts, STOP_PROMPTS_MS, STOP_OPEN_CALLS_MS, STOP_RELEASE_MS, STOP_CHILD_EXIT_MS } from '../fleet-sprint/sprint-stop.mjs';
import { createChildStopper } from '../src/supervisor/stop-child.mjs';
import { SPRINT_STOP_SCRIPT, SPRINT_RESTART_SCRIPT } from '../src/supervisor/dashboard.mjs';

const quiet = () => ({ lines: [], log(...a) { this.lines.push(a.join(' ')); }, error(...a) { this.lines.push(a.join(' ')); } });

describe('a run that failed by itself', () => {
    test('ends no prompt, cancels no call, and keeps the failure grace', async () => {
        const err = new Error('planner retries exhausted');
        const never = () => assert.fail('only for a stopped run');
        await settleStoppedRun({ err, stopSignal: new AbortController().signal, endPrompts: never, publishState: never });
        await settleStoppedRun({ err, stopSignal: undefined, endPrompts: never, publishState: never });
        const steps = [];
        await releaseRunMembers({ stopped: false, endOpenCalls: never, releaseReservation: async () => { steps.push('release'); } });

        const proc = new EventEmitter();
        const out = quiet();
        const done = finishFailedSprint({
            err, proc, out, viewerPort: 1, graceMs: 600_000,
            server: { close: () => steps.push('close') }, closeTransport: async () => {}, exit: () => steps.push('exit'),
        });
        await new Promise((r) => setTimeout(r, 50));
        assert.deepEqual(steps, ['release'], 'still lingering');
        assert.ok(out.lines.some((l) => /Dashboard remains live/.test(l)));
        proc.emit('SIGINT');
        await done;
    });
});

describe('a stopped run', () => {
    const stopped = async (over = {}) => {
        const err = new Error('cancelled');
        const stop = new AbortController();
        stop.abort();
        await settleStoppedRun({ err, stopSignal: stop.signal, endPrompts: async () => ({ members: [], notEnded: [] }), ...over });
        return err;
    };

    test('exits without the grace', async () => {
        const steps = [];
        await finishFailedSprint({
            err: await stopped(), proc: new EventEmitter(), out: quiet(), viewerPort: 1, graceMs: 600_000,
            server: { close: () => steps.push('close') }, closeTransport: async () => { steps.push('transport'); }, exit: (c) => steps.push(`exit:${c}`),
        });
        assert.deepEqual(steps, ['close', 'transport', 'exit:1']);
    });

    test('a fleet server that never answers the release cannot hold up the exit', async () => {
        const out = quiet();
        await releaseRunMembers({ stopped: true, endOpenCalls: async () => 2, releaseReservation: () => new Promise(() => {}), releaseLimitMs: 30, out });
        assert.ok(out.lines.some((l) => /WARNING: the member reservations could not be released/.test(l)));
    });

    test('the supervisor waits longer than all steps of the exit together', () => {
        assert.ok(STOP_CHILD_EXIT_MS >= STOP_PROMPTS_MS + STOP_OPEN_CALLS_MS + STOP_RELEASE_MS + 10_000);
    });
});

test('endSprintPrompts: a refused call and an answer without an outcome both count as not ended', async () => {
    const client = {
        listTools: async () => ({ tools: [{ name: 'stop_prompt', inputSchema: { properties: { sprint_id: {} } } }] }),
        callTool: async (_tool, args) => {
            if (args.member_name === 'a') throw new Error('timed out');
            if (args.member_name === 'b') return { content: [{ type: 'text', text: 'stopped' }] };
            return { content: [], structuredContent: { outcome: 'not_running' } };
        },
    };
    const r = await endSprintPrompts({ client, members: ['a', 'b', 'c'], sprintId: 's' });
    assert.deepEqual(r.notEnded, ['a', 'b']);
    const down = await endSprintPrompts({ client: { listTools: async () => { throw new Error('refused'); } }, members: ['a'], sprintId: 's' });
    assert.deepEqual(down.notEnded, ['a']);
    assert.match(down.members[0].detail, /refused/);
});

describe('asking the sprint process to stop', () => {
    const stopper = (over) => createChildStopper({
        resolvePort: () => 1, proxyStop: async () => ({ statusCode: 200 }), readTerminalState: () => null, isPidAlive: () => true, exitTimeoutMs: 60, pollMs: 5, ...over,
    });
    const entry = { sprintId: 's', childPid: 4 };
    test('one that does not end in time, has no port or refuses is left to the kill', async () => {
        assert.equal((await stopper({})(entry)).exited, false);
        assert.equal((await stopper({ resolvePort: () => undefined, isPidAlive: () => false })(entry)).exited, false);
        assert.equal((await stopper({ proxyStop: async () => ({ statusCode: 403 }), isPidAlive: () => false })(entry)).exited, false);
    });
    test('one that failed by itself, before or during the stop, is left to the kill at once', async () => {
        const failed = { status: 'failed', extensions: {} };
        const before = stopper({ readTerminalState: () => failed, proxyStop: () => assert.fail('nothing to stop'), exitTimeoutMs: 600_000 });
        assert.equal((await before(entry)).exited, false);
        let asked = false;
        const during = stopper({ proxyStop: async () => { asked = true; return { statusCode: 200 }; }, readTerminalState: () => (asked ? failed : null), exitTimeoutMs: 600_000 });
        assert.equal((await during(entry)).exited, false);
    });
});

/** Click a button of the page; `audit` is what the force-release answers. */
async function click(script, cls, audit) {
    const requests = [];
    const boxes = [];
    let handler;
    const resultEl = { style: {}, textContent: '', appendChild() {} };
    const section = { querySelector: () => null, removed: false, remove() { this.removed = true; } };
    const btn = { disabled: false, getAttribute: () => 'sprint-1', closest: (sel) => (sel === cls ? btn : (sel.startsWith('section') ? section : null)) };
    vm.runInNewContext(script, {
        confirm: () => true, window: { prompt: () => '' }, encodeURIComponent,
        document: {
            addEventListener: (ev, fn) => { if (ev === 'click') handler = fn; },
            querySelector: () => resultEl,
            getElementById: () => ({ parentNode: { insertBefore: (box) => boxes.push(box) } }),
            createElement: () => ({ style: {}, setAttribute() {} }),
        },
        fetch: async (url) => {
            requests.push(url);
            return { status: 200, json: async () => ({ audit }) };
        },
    });
    handler({ target: btn });
    await new Promise((r) => setTimeout(r, 30));
    return { requests, notices: boxes.map((b) => b.textContent), resultEl };
}

describe('dashboard buttons when a prompt could not be shown to have ended', () => {
    const base = { issueRoots: ['PROJ-1'], members: ['alice', 'bob'], branch: 'feat/x', base: 'main', goal: 'P1' };
    const notEnded = { ...base, stop: { notEnded: ['bob'], members: [{ member: 'alice', outcome: 'stopped' }, { member: 'bob', outcome: 'not_confirmed', detail: 'no answer' }] } };

    test('Stop names the member outside the rows that are redrawn', async () => {
        const r = await click(SPRINT_STOP_SCRIPT, '.btn-stop-sprint', notEnded);
        assert.equal(r.notices.length, 1);
        assert.match(r.notices[0], /bob \(no answer\)/);
        assert.doesNotMatch(r.notices[0], /alice/);
        assert.equal((await click(SPRINT_STOP_SCRIPT, '.btn-stop-sprint', base)).notices.length, 0);
    });

    test('Restart names the member and does not start the new sprint; otherwise it starts it', async () => {
        const r = await click(SPRINT_RESTART_SCRIPT, '.btn-restart-sprint', notEnded);
        assert.match(r.notices[0], /bob \(no answer\).*NOT started again/);
        assert.deepEqual(r.requests, ['/api/reservations/sprint-1/force-release']);
        assert.equal(r.resultEl.textContent, 'Stopped, not restarted.');
        const ok = await click(SPRINT_RESTART_SCRIPT, '.btn-restart-sprint', base);
        assert.deepEqual(ok.requests, ['/api/reservations/sprint-1/force-release', '/api/sprints']);
    });
});
