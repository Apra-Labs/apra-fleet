import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { autoStartFleetServer } from '../src/client/auto-start.mjs';

// Windows console close (SIGHUP) and Ctrl+Break (SIGBREAK): the OS force-kills
// the process shortly after, often before the 'exit' event, so the client
// lock must be released from the signal itself -- without changing whether
// the process stops. Driven with an injected platform and a fake process; no
// real signals, no real server.

const URL_ = 'http://127.0.0.1:7999/mcp';
const SIGNALS = ['SIGHUP', 'SIGBREAK'];
const DEFAULT_CODE = { SIGHUP: 128 + 1, SIGBREAK: 128 + 21 };

/** A process-like emitter whose exit() only records the code. */
function fakeProc() {
    const p = new EventEmitter();
    p.exits = [];
    p.exit = (code) => { p.exits.push(code); };
    return p;
}

describe('autoStartFleetServer -- Windows console-close lock release', () => {
    let dataDir;
    let env;
    const lockPath = () => path.join(dataDir, 'client-autostart.lock');

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-autostart-sig-'));
        env = { APRA_FLEET_DATA_DIR: dataDir };
    });
    afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

    /**
     * Deps for one attempt. `duringWait(proc)` runs inside the first /health
     * probe after `start` was launched (the lock is held then). The server comes
     * up on the following probe unless `serverComesUp` is false.
     */
    function deps({ platform = 'win32', proc = fakeProc(), duringWait = () => {}, serverComesUp = true, timeoutMs = 5000 } = {}) {
        const state = { started: false, waitProbes: 0, exitHookCalls: 0 };
        return {
            proc,
            state,
            d: {
                env, platform, proc, timeoutMs,
                startCommand: { command: 'never-run', args: ['start'] },
                healthVersion: async () => null,
                sleep: () => new Promise((r) => setTimeout(r, 5)),
                onExit: () => {}, // capture-only: no exit hook ever runs in these tests
                offExit: () => {},
                runStart: () => { state.started = true; return { done: new Promise(() => {}), kill() {} }; },
                checkRunningInstance: async () => {
                    if (!state.started) return { running: false, state: 'gone' };
                    state.waitProbes++;
                    if (state.waitProbes === 1) { duringWait(proc); return { running: false, state: 'gone' }; }
                    return serverComesUp ? { running: true, state: 'running', url: URL_, pid: 4321 } : { running: false, state: 'gone' };
                },
            },
        };
    }

    for (const sig of SIGNALS) {
        test(`${sig} during the /health wait removes this attempt's lock synchronously`, async () => {
            let before = null;
            let after = null;
            const { d, proc } = deps({
                duringWait: (p) => {
                    before = fs.existsSync(lockPath());
                    p.emit(sig);
                    after = fs.existsSync(lockPath()); // same tick: nothing else ran in between
                },
            });
            const r = await autoStartFleetServer(d);
            assert.strictEqual(r.started, true);
            assert.strictEqual(before, true, 'the lock was held during the wait');
            assert.strictEqual(after, false, `${sig} released the lock before any exit hook`);
            assert.deepStrictEqual(proc.exits, [DEFAULT_CODE[sig]], 'sole listener -> default-equivalent exit');
        });
    }

    test("a lock rewritten by another process before the signal is left in place", async () => {
        const foreign = { pid: process.pid + 1, at: 12345 };
        let afterSignal = null;
        const { d } = deps({
            duringWait: (p) => {
                fs.writeFileSync(lockPath(), JSON.stringify(foreign));
                p.emit('SIGHUP');
                afterSignal = JSON.parse(fs.readFileSync(lockPath(), 'utf8'));
            },
        });
        await autoStartFleetServer(d);
        assert.deepStrictEqual(afterSignal, foreign, 'signal did not remove a foreign lock');
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(lockPath(), 'utf8')), foreign);
    });

    test('a lock with the same pid but a different `at` is left in place', async () => {
        let afterSignal = null;
        const { d } = deps({
            duringWait: (p) => {
                fs.writeFileSync(lockPath(), JSON.stringify({ pid: process.pid, at: 1 }));
                p.emit('SIGBREAK');
                afterSignal = fs.existsSync(lockPath());
            },
        });
        await autoStartFleetServer(d);
        assert.strictEqual(afterSignal, true);
    });

    for (const sig of SIGNALS) {
        test(`${sig} with another listener registered first: the auto-start listener does not exit`, async () => {
            const proc = fakeProc();
            let otherCalls = 0;
            proc.on(sig, () => { otherCalls++; });
            let lockAfter = null;
            const { d } = deps({ proc, duringWait: (p) => { p.emit(sig); lockAfter = fs.existsSync(lockPath()); } });
            await autoStartFleetServer(d);
            assert.strictEqual(otherCalls, 1, 'the other listener still ran');
            assert.strictEqual(lockAfter, false, 'lock still released');
            assert.deepStrictEqual(proc.exits, [], 'auto-start listener left the stop to the other listener');
            assert.strictEqual(proc.listenerCount(sig), 1, 'only the other listener remains');
        });
    }

    test('listener counts return to their prior values after success', async () => {
        const proc = fakeProc();
        proc.on('SIGHUP', () => {});
        const prior = SIGNALS.map((s) => proc.listenerCount(s));
        let during = null;
        const { d } = deps({ proc, duringWait: (p) => { during = SIGNALS.map((s) => p.listenerCount(s)); } });
        await autoStartFleetServer(d);
        assert.deepStrictEqual(during, prior.map((n) => n + 1), 'one listener per signal while the lock is held');
        assert.deepStrictEqual(SIGNALS.map((s) => proc.listenerCount(s)), prior);
    });

    test('listener counts return to their prior values after a timeout', async () => {
        const proc = fakeProc();
        const prior = SIGNALS.map((s) => proc.listenerCount(s));
        const { d } = deps({ proc, serverComesUp: false, timeoutMs: 300 });
        await assert.rejects(autoStartFleetServer(d), (e) => e.code === 'AUTOSTART_TIMEOUT');
        assert.deepStrictEqual(SIGNALS.map((s) => proc.listenerCount(s)), prior);
        assert.strictEqual(fs.existsSync(lockPath()), false);
    });

    for (const platform of ['linux', 'darwin']) {
        test(`platform ${platform}: no SIGHUP/SIGBREAK listener is added during the attempt`, async () => {
            let during = null;
            const { d, proc } = deps({ platform, duringWait: (p) => { during = SIGNALS.map((s) => p.listenerCount(s)); } });
            await autoStartFleetServer(d);
            assert.deepStrictEqual(during, [0, 0]);
            assert.deepStrictEqual(proc.exits, []);
        });
    }
});
