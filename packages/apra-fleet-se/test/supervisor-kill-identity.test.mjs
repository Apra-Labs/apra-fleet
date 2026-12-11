// Force-release must never kill a recorded pid that now belongs to another
// process. Real child processes stand in for the sprint child and for an
// unrelated process that reused its pid; only children this test spawned are
// ever signalled, and every one is cleaned up in afterEach.
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { createLedger, LEDGER_FILENAME } from '../src/supervisor/ledger.mjs';
import { createHistory, HISTORY_FILENAME } from '../src/supervisor/history.mjs';
import { createReconciler, killPid } from '../src/supervisor/reconcile.mjs';
import { readProcessCommandLine, commandLineHasArg, verifySprintChild, psCommandLineArgs } from '../src/supervisor/process-identity.mjs';

const TIMEOUT = 90_000;
const children = [];

function alive(pid) {
    try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

/** A live, idle node child whose argv carries `extraArgs` after `--`. */
function spawnIdle(extraArgs) {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)', '--', ...extraArgs], { stdio: 'ignore', windowsHide: true });
    children.push(child);
    return child;
}

async function waitDead(pid, ms = 15_000) {
    const end = Date.now() + ms;
    while (alive(pid)) {
        if (Date.now() > end) return false;
        // eslint-disable-next-line no-await-in-loop
        await new Promise((r) => setTimeout(r, 100));
    }
    return true;
}

afterEach(() => {
    while (children.length) {
        const c = children.pop();
        if (c.exitCode === null && c.signalCode === null) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
    }
});

describe('process identity: command-line match', () => {
    test('--run-id matches whole tokens only', () => {
        assert.equal(commandLineHasArg('node cli.mjs --run-id sp-1 --x', '--run-id', 'sp-1'), true);
        assert.equal(commandLineHasArg('node cli.mjs --run-id=sp-1', '--run-id', 'sp-1'), true);
        assert.equal(commandLineHasArg('node cli.mjs --run-id "sp-1"', '--run-id', 'sp-1'), true);
        assert.equal(commandLineHasArg('node cli.mjs --run-id sp-12', '--run-id', 'sp-1'), false);
        assert.equal(commandLineHasArg('node cli.mjs --run-id xsp-1', '--run-id', 'sp-1'), false);
        assert.equal(commandLineHasArg('notepad.exe', '--run-id', 'sp-1'), false);
    });

    test('the reader returns this process command line and null for a dead pid', { timeout: TIMEOUT }, async () => {
        const own = await readProcessCommandLine(process.pid);
        assert.ok(own && own.toLowerCase().includes('node'), String(own));
        assert.equal(await readProcessCommandLine(2147483646), null);
    });

    test('on macOS the ps reader asks for the unlimited-width command line', async () => {
        assert.deepEqual(psCommandLineArgs(42).slice(0, 1), ['-ww']);
        let seen = null;
        const execFile = async (file, args) => { seen = [file, ...args]; return { stdout: 'node cli.mjs --run-id sp-1\n' }; };
        assert.equal(await readProcessCommandLine(42, 'darwin', { execFile }), 'node cli.mjs --run-id sp-1');
        assert.ok(seen && seen[0] === 'ps' && seen.includes('-ww'), String(seen));
    });

    test('a long command line is read whole, so --run-id at its end still matches', { timeout: TIMEOUT }, async () => {
        const child = spawnIdle(['--pad', 'x'.repeat(4000), '--run-id', 'sp-long-1']);
        const cmd = await readProcessCommandLine(child.pid);
        assert.ok(cmd && commandLineHasArg(cmd, '--run-id', 'sp-long-1'), `length ${cmd && cmd.length}`);
        if (process.platform !== 'win32') {
            // The ps path itself (the reader macOS uses), on any POSIX host.
            const viaPs = await readProcessCommandLine(child.pid, 'darwin');
            assert.ok(viaPs && commandLineHasArg(viaPs, '--run-id', 'sp-long-1'), `ps length ${viaPs && viaPs.length}`);
        }
        assert.equal(await killPid(child.pid, { sprintId: 'sp-long-1' }), true);
        assert.equal(await waitDead(child.pid), true);
    });

    test('a dead pid is reported gone', { timeout: TIMEOUT }, async () => {
        const child = spawnIdle(['--run-id', 'gone-1']);
        child.kill('SIGKILL');
        await waitDead(child.pid);
        assert.equal((await verifySprintChild(child.pid, { sprintId: 'gone-1' })).status, 'gone');
    });
});

describe('killPid against real processes', () => {
    test('the sprint child (argv carries --run-id <sprintId>) is killed', { timeout: TIMEOUT }, async () => {
        const child = spawnIdle(['--run-id', 'sp-own-1']);
        assert.equal(await killPid(child.pid, { sprintId: 'sp-own-1' }), true);
        assert.equal(await waitDead(child.pid), true, 'the confirmed sprint child must exit');
    });

    test('a reused pid (a live process without the sprint --run-id) is refused and left running', { timeout: TIMEOUT }, async () => {
        const unrelated = spawnIdle(['--run-id', 'someone-else']);
        const r = await killPid(unrelated.pid, { sprintId: 'sp-reused-1' });
        assert.equal(typeof r, 'object');
        assert.equal(r.killed, false);
        assert.match(r.refused, /reused/);
        await new Promise((res) => setTimeout(res, 300));
        assert.equal(alive(unrelated.pid), true, 'the unrelated process must survive');
    });

    test('an older record with no sprint identity is refused and the process left running', { timeout: TIMEOUT }, async () => {
        const unrelated = spawnIdle([]);
        const r = await killPid(unrelated.pid, {});
        assert.equal(r.killed, false);
        assert.match(r.refused, /no recorded sprint identity/);
        assert.equal(alive(unrelated.pid), true);
    });

    test('force-release of a ledger entry whose pid was reused releases the reservation but does not kill', { timeout: TIMEOUT }, async () => {
        const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kill-identity-'));
        try {
            const ledger = createLedger({ filePath: path.join(dir, LEDGER_FILENAME) });
            await ledger.start();
            const history = createHistory({ filePath: path.join(dir, HISTORY_FILENAME) });
            await history.start();
            const unrelated = spawnIdle(['--run-id', 'not-this-sprint']);
            await ledger.claim('sp-ledger-1', { members: ['m1'], issueRoots: ['r1'], childPid: unrelated.pid });
            const reconciler = createReconciler({ ledger, history, killPid, logger: { log() {}, warn() {} } });

            const out = await reconciler.forceRelease('sp-ledger-1');
            assert.equal(out.killed, false);
            assert.match(out.killRefused, /reused/);
            assert.equal(ledger.get('sp-ledger-1'), undefined);
            assert.equal(history.list().at(-1).killed, false);
            await new Promise((res) => setTimeout(res, 300));
            assert.equal(alive(unrelated.pid), true, 'the unrelated process must survive force-release');
        } finally {
            await fsp.rm(dir, { recursive: true, force: true });
        }
    });
});
