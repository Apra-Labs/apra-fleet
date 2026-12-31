import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

import { installFatalDiagnosticsGuard, isBrokenOutputPipeError } from '../fleet-sprint/fatal-diagnostics.mjs';
import { scaledTimeout } from './helpers/scaled-timeout.mjs';

// Regression pin for the phase-sequence-order 100%-CPU hang (see the BROKEN
// OUTPUT PIPE note in fleet-sprint/fatal-diagnostics.mjs).
//
// GUARDS: the broken-output-pipe branch at the top of
// installFatalDiagnosticsGuard's handler (isBrokenOutputPipeError -> log once,
// drop the rest, never publishState). Root cause it fixes: the guard's
// uncaughtException listener logged every error through a console write to
// the process's own stdout; once that stdout pipe lost its reader, every write
// raised EPIPE (asynchronously on macOS), which came back as the next
// uncaughtException, was logged again, and so on forever at 100% CPU.
//
// Reverting that branch makes:
//   - the unit test below fail by assertion (every EPIPE is logged as [FATAL]
//     and published as a terminal sprint failure), and
//   - the child-process test fail by timeout where pipe writes report EPIPE
//     asynchronously (macOS): the child never exits while its stdout is dead.
//
// Both tests leave nothing on disk: the child runs from `node -e` (no script
// file) and writes only to its own pipes.

/** Captures the listeners the guard registers instead of installing them on the live process (node:test owns the real ones). */
function spyOnProcessOn() {
    const original = process.on.bind(process);
    const captured = {};
    process.on = (event, listener) => {
        if (event === 'uncaughtException' || event === 'unhandledRejection') {
            captured[event] = listener;
            return process;
        }
        return original(event, listener);
    };
    return {
        getListener: (event) => captured[event],
        restore: () => { process.on = original; },
    };
}

function epipeError() {
    const err = new Error('write EPIPE');
    err.code = 'EPIPE';
    err.syscall = 'write';
    err.errno = -32;
    return err;
}

describe('fatal-diagnostics guard: a broken output pipe never feeds itself', () => {
    test('isBrokenOutputPipeError matches only write EPIPE and destroyed-stream errors', () => {
        assert.equal(isBrokenOutputPipeError(epipeError()), true);
        assert.equal(isBrokenOutputPipeError(Object.assign(new Error('x'), { code: 'ERR_STREAM_DESTROYED' })), true);
        assert.equal(isBrokenOutputPipeError(Object.assign(new Error('x'), { code: 'EPIPE', syscall: 'read' })), false);
        assert.equal(isBrokenOutputPipeError(new Error('ordinary crash')), false);
        assert.equal(isBrokenOutputPipeError(null), false);
        assert.equal(isBrokenOutputPipeError('EPIPE'), false);
    });

    test('repeated EPIPE errors are logged once as WARN and never published as a terminal failure', () => {
        const spy = spyOnProcessOn();
        const logLines = [];
        const published = [];
        try {
            installFatalDiagnosticsGuard({
                log: (msg) => logLines.push(msg),
                publishState: (ns, data) => published.push({ ns, data }),
                phaseOf: () => 'Plan',
            });
            const onUncaught = spy.getListener('uncaughtException');
            const onRejection = spy.getListener('unhandledRejection');
            for (let i = 0; i < 1000; i++) onUncaught(epipeError());
            onRejection(Object.assign(new Error('destroyed'), { code: 'ERR_STREAM_DESTROYED' }));
            assert.equal(logLines.length, 1, `expected one report, got ${logLines.length}`);
            assert.match(logLines[0], /^\[WARN\] uncaughtException: output write failed \(EPIPE on write\)/);
            assert.equal(published.length, 0, 'a dead output pipe is not a sprint failure');

            // An ordinary crash after that is still reported as FATAL.
            onUncaught(new Error('real crash'));
            assert.equal(logLines.length, 2);
            assert.match(logLines[1], /^\[FATAL\] uncaughtException \(last known phase: Plan\): real crash/);
            assert.equal(published.length, 1);
        } finally {
            spy.restore();
        }
    });

    const CHILD_EXIT_BUDGET_MS = scaledTimeout(10_000);

    test('a process whose stdout reader goes away exits instead of spinning', { timeout: CHILD_EXIT_BUDGET_MS + 5_000 }, async () => {
        const guardUrl = pathToFileURL(path.resolve(import.meta.dirname, '../fleet-sprint/fatal-diagnostics.mjs')).href;
        // The child installs the real guard (process-level listeners, logging
        // through console.log to its piped stdout), announces READY, then keeps
        // writing for a short burst after its reader is gone. Nothing else
        // holds the event loop open, so a guard that stops answering EPIPE
        // with another write lets it exit; the old guard looped forever.
        const childSrc = `
            import { installFatalDiagnosticsGuard } from ${JSON.stringify(guardUrl)};
            import { writeSync } from 'node:fs';
            let reports = 0;
            installFatalDiagnosticsGuard({ log: (m) => { reports++; console.log(m); } });
            process.on('exit', () => { try { writeSync(2, 'REPORTS=' + reports + '\\n'); } catch {} });
            console.log('READY');
            let n = 0;
            const burst = () => { console.log('line ' + n + ' ' + 'x'.repeat(4096)); if (++n < 50) setTimeout(burst, 5); };
            setTimeout(burst, 100);
        `;
        const child = spawn(process.execPath, ['--input-type=module', '-e', childSrc], { stdio: ['ignore', 'pipe', 'pipe'] });
        let stderr = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (d) => { stderr += d; });
        const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
        try {
            await new Promise((resolve, reject) => {
                let buf = '';
                child.stdout.setEncoding('utf8');
                child.stdout.on('data', (d) => {
                    buf += d;
                    if (buf.includes('READY')) resolve();
                });
                child.on('exit', () => reject(new Error(`child exited before READY; stderr: ${stderr}`)));
            });
            // Drop the reader: every later child write to stdout fails with EPIPE.
            child.stdout.destroy();

            let timer;
            const outcome = await Promise.race([
                exited,
                new Promise((resolve) => { timer = setTimeout(() => resolve(null), CHILD_EXIT_BUDGET_MS); }),
            ]);
            clearTimeout(timer);
            assert.ok(outcome, `child still running ${CHILD_EXIT_BUDGET_MS}ms after its stdout reader went away (broken-pipe loop)`);
            assert.equal(outcome.code, 0, `child exit ${JSON.stringify(outcome)}; stderr: ${stderr}`);
            const m = /REPORTS=(\d+)/.exec(stderr);
            assert.ok(m, `child never reported its guard log count; stderr: ${stderr}`);
            assert.ok(Number(m[1]) <= 1, `guard logged ${m[1]} times after the pipe broke; expected at most one report`);
        } finally {
            // Only ever our own spawned child.
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }
    });
});
