// The parts of a stop that need no sprint process: which runs count as
// stopped, the release step, and what the dashboard buttons show and do.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';

import { releaseRunMembers, releaseOnStopSigint, finishFailedSprint } from '../bin/cli.mjs';
import { settleStoppedRun, endSprintPrompts, STOP_PROMPTS_MS, STOP_TEARDOWN_MS, STOP_OPEN_CALLS_MS, STOP_RELEASE_MS, STOP_CHILD_EXIT_MS } from '../fleet-sprint/sprint-stop.mjs';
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

    test('Ctrl-C while it stops releases the members, then lets the viewer save the state, then exits', async () => {
        for (const saved of [false, true]) {
            const steps = [];
            const proc = new EventEmitter();
            proc.on('SIGINT', () => steps.push('viewer saves'));
            const drop = releaseOnStopSigint({
                proc, exit: (c) => steps.push(`exit:${c}`), stateSaved: () => saved,
                releaseReservation: async () => { await new Promise((r) => setTimeout(r, 10)); steps.push('release'); },
                closeTransport: async () => { steps.push('close'); },
            });
            proc.emit('SIGINT');
            assert.equal(proc.listenerCount('SIGINT'), 0, 'a second Ctrl-C exits at once');
            await new Promise((r) => setTimeout(r, 60));
            assert.deepEqual(steps, ['release', 'close', ...(saved ? [] : ['viewer saves']), 'exit:130']);
            drop();
        }
    });

    test('the supervisor waits longer than all steps of the exit together', () => {
        assert.ok(STOP_CHILD_EXIT_MS >= STOP_PROMPTS_MS + STOP_TEARDOWN_MS + STOP_OPEN_CALLS_MS + STOP_RELEASE_MS + 10_000);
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

/** A page element, enough of one for the scripts. */
const element = () => {
    const el = { style: {}, textContent: '', children: [], disabled: false, setAttribute() {}, appendChild(c) { this.children.push(c); }, addEventListener(ev, fn) { this[ev] = fn; } };
    return el;
};

/**
 * Click a button of the page. `audit` is what the force-release answers;
 * `respond(url)` overrides an answer. `ok` answers the "start anyway?" question.
 */
async function click(script, cls, audit, { respond = () => undefined, ok = true } = {}) {
    const requests = [];
    const asked = [];
    const boxes = [];
    let handler;
    const resultEl = element();
    const section = { querySelector: () => null, remove() {} };
    const btn = { disabled: false, getAttribute: () => 'sprint-1', closest: (sel) => (sel === cls ? btn : (sel.startsWith('section') ? section : null)) };
    vm.runInNewContext(script, {
        confirm: (q) => { asked.push(q); return asked.length === 1 || ok; }, window: { prompt: () => '' }, encodeURIComponent,
        setTimeout: (fn) => setImmediate(fn),
        document: {
            addEventListener: (ev, fn) => { if (ev === 'click') handler = fn; },
            querySelector: () => resultEl,
            getElementById: () => ({ parentNode: { insertBefore: (box) => boxes.push(box) } }),
            createElement: element,
        },
        fetch: async (url, init) => {
            requests.push({ url, body: init && init.body ? JSON.parse(init.body) : undefined });
            const r = await respond(url) ?? (url === '/api/sprints' ? { status: 201, json: { sprintId: 'sprint-2' } } : { status: 200, json: { audit } });
            return { status: r.status, json: async () => r.json };
        },
    });
    handler({ target: btn });
    const settle = () => new Promise((r) => setTimeout(r, 60));
    await settle();
    return { requests, asked: asked.slice(1), boxes, notices: boxes.map((b) => b.textContent), resultEl, btn, settle, launches: () => requests.filter((q) => q.url === '/api/sprints') };
}

describe('dashboard buttons after a stop', () => {
    const launch = { branch: 'feat/x', base: 'main', goal: 'P1', maxCycles: 3, dispatchTimeoutS: null, tierPolicy: 'economy', tierOverrides: null };
    const base = { issueRoots: ['PROJ-1'], members: ['alice', 'bob'], ...launch };
    const withStop = (outcome) => ({ ...base, stop: { notEnded: ['bob'], members: [{ member: 'alice', outcome: 'stopped' }, { member: 'bob', outcome, detail: 'why' }] } });
    const launchBody = { issue: 'PROJ-1', members: ['alice', 'bob'], branch: 'feat/x', base: 'main', goal: 'P1', maxCycles: 3, tierPolicy: 'economy' };
    const restart = (audit, over) => click(SPRINT_RESTART_SCRIPT, '.btn-restart-sprint', audit, over);

    test('Stop names the member outside the rows that are redrawn', async () => {
        const r = await click(SPRINT_STOP_SCRIPT, '.btn-stop-sprint', withStop('not_confirmed'));
        assert.equal(r.notices.length, 1);
        assert.match(r.notices[0], /may still be working on its prompt: bob \(why\)/);
        assert.doesNotMatch(r.notices[0], /alice/);
        assert.equal((await click(SPRINT_STOP_SCRIPT, '.btn-stop-sprint', base)).notices.length, 0);
    });

    test('Restart relaunches without a question when every prompt has ended', async () => {
        const r = await restart(base);
        assert.deepEqual(r.asked, []);
        assert.deepEqual(r.notices, []);
        assert.deepEqual(r.launches().map((q) => q.body), [launchBody]);
    });

    test('Restart relaunches without a question, with a notice, when nothing is known about a prompt', async () => {
        const r = await restart(withStop('unknown'));
        assert.deepEqual(r.asked, []);
        assert.match(r.notices[0], /could not be checked .*bob \(why\)/);
        assert.equal(r.launches().length, 1);
    });

    test('Restart asks when a prompt may still be running, and OK relaunches', async () => {
        const r = await restart(withStop('not_confirmed'));
        assert.equal(r.asked.length, 1);
        assert.match(r.asked[0], /still be running on bob\. Start the new sprint anyway\?/);
        assert.deepEqual(r.launches().map((q) => q.body), [launchBody]);
    });

    test('Cancel starts nothing and keeps the launch values behind one button', async () => {
        const r = await restart(withStop('not_confirmed'), { ok: false });
        assert.equal(r.launches().length, 0);
        assert.equal(r.resultEl.textContent, 'Stopped, not restarted.');
        const button = r.boxes[0].children.find((c) => c.textContent === 'Start it again now');
        button.click();
        await r.settle();
        assert.deepEqual(r.launches().map((q) => q.body), [launchBody]);
    });

    // A gateway gave up on the answer, or the connection dropped; the stop went on.
    for (const [name, lost] of [['a gateway timeout', () => ({ status: 500, json: { error: 'app_timeout' } })], ['a dropped connection', () => { throw new Error('Failed to fetch'); }]]) {
        test(`Restart still relaunches, once, when the answer is lost to ${name}`, async () => {
            let polls = 0;
            const respond = (url) => {
                if (url.endsWith('/force-release')) return lost();
                if (url !== '/api/sprints/sprint-1') return undefined;
                polls += 1;
                if (polls === 1) return { status: 200, json: { live: true } };
                if (polls === 2) return { status: 200, json: { latest: { event: 'finished' } } };
                return { status: 200, json: { latest: { event: 'force-released', issueRoots: base.issueRoots, members: base.members, launch } } };
            };
            const r = await restart(null, { respond });
            assert.deepEqual(r.launches().map((q) => q.body), [launchBody]);
            assert.equal(r.requests.filter((q) => q.url.endsWith('/force-release')).length, 1);
        });
    }

    test('a force-release that really failed shows its error and starts nothing', async () => {
        const r = await restart(null, { respond: (url) => (url.endsWith('/force-release') ? { status: 500, json: { error: 'disk full' } } : { status: 200, json: { live: true } }) });
        await r.settle();
        assert.equal(r.launches().length, 0);
        assert.match(r.resultEl.textContent, /disk full/);
        assert.equal(r.btn.disabled, false);
    });
});
