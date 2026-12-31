// Shutdown must not abandon history writes: the watchdog and spawner record
// history events fire-and-forget, so stop() has to wait out an in-flight
// watchdog pass and then drain the history (and ledger) write chains.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createSupervisor } from '../src/supervisor/server.mjs';
import { createLedger, LEDGER_FILENAME } from '../src/supervisor/ledger.mjs';
import { createHistory, HISTORY_FILENAME } from '../src/supervisor/history.mjs';
import { createWatchdog } from '../src/supervisor/watchdog.mjs';

const silent = { log() {}, error() {}, warn() {} };
const tick = () => new Promise((r) => setImmediate(r));

function gatedWriteFs() {
    let release;
    const gate = new Promise((r) => { release = r; });
    let started;
    const writeStarted = new Promise((r) => { started = r; });
    const fs = { ...fsp, writeFile: async (...a) => { started(); await gate; return fsp.writeFile(...a); } };
    return { fs, release, writeStarted };
}

test('supervisor shutdown drains a history write that is still in flight', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'drain-'));
    try {
        const { fs, release, writeStarted } = gatedWriteFs();
        const ledger = createLedger({ filePath: path.join(dir, LEDGER_FILENAME) });
        await ledger.start();
        const history = createHistory({ filePath: path.join(dir, HISTORY_FILENAME), fs });
        await history.start();
        const supervisor = createSupervisor({ port: 0, ledger, history, logger: silent });
        await supervisor.start();
        // Fire-and-forget, exactly as the watchdog/spawner do.
        history.record({ sprintId: 's1', event: 'finished' }).catch(() => {});
        await writeStarted;
        let stopped = false;
        const stopping = supervisor.stop('test').then(() => { stopped = true; });
        await tick(); await tick();
        assert.equal(stopped, false, 'shutdown must wait for the pending history write');
        release();
        await stopping;
        const saved = JSON.parse(await fsp.readFile(path.join(dir, HISTORY_FILENAME), 'utf-8'));
        assert.ok(JSON.stringify(saved).includes('s1'), 'the event is on disk after shutdown');
        await fsp.rm(dir, { recursive: true });
    } finally {
        await fsp.rm(dir, { recursive: true, force: true });
    }
});

test('watchdog.stop() waits for a classify pass already in progress', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'drain-'));
    try {
        const ledger = createLedger({ filePath: path.join(dir, LEDGER_FILENAME) });
        await ledger.start();
        const history = createHistory({ filePath: path.join(dir, HISTORY_FILENAME) });
        await history.start();
        await ledger.claim('s1', { members: ['alice'], issueRoots: ['PROJ-1'] });
        await ledger.setChildPid('s1', 7001);
        let release;
        const gate = new Promise((r) => { release = r; });
        const watchdog = createWatchdog({
            ledger, history, logger: silent,
            isChildAlive: async () => { await gate; return false; },
            hasTerminalState: () => null,
            recordTerminalError: () => {},
        });
        const pass = watchdog.classifyAll();
        await tick();
        let stopped = false;
        const stopping = watchdog.stop().then(() => { stopped = true; });
        await tick(); await tick();
        assert.equal(stopped, false, 'stop() must wait for the in-flight pass');
        assert.ok(ledger.get('s1'), 'pass has not released yet');
        release();
        await stopping;
        await pass;
        assert.equal(ledger.get('s1'), undefined, 'the pass finished before stop() resolved');
        await history.stop();
        await ledger.stop();
        await fsp.rm(dir, { recursive: true });
    } finally {
        await fsp.rm(dir, { recursive: true, force: true });
    }
});
