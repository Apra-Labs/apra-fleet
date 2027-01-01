// A supervisor in this process, wired like bin/serve.mjs as far as the
// stalled / crashed / could-not-start messages go: real ledger, history,
// spawner, watchdog, reconciler, launch controller and sprint-notices over one
// temp data directory, with a fake fleet server on a loopback port, fake
// child processes and a fixed clock.
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createLedger, LEDGER_FILENAME } from '../../src/supervisor/ledger.mjs';
import { createHistory, HISTORY_FILENAME } from '../../src/supervisor/history.mjs';
import { createSpawner } from '../../src/supervisor/spawner.mjs';
import { createWatchdog, defaultHasTerminalState } from '../../src/supervisor/watchdog.mjs';
import { createReconciler } from '../../src/supervisor/reconcile.mjs';
import { createSprintController } from '../../src/supervisor/api.mjs';
import { createFleetNotifyApi } from '../../src/supervisor/fleet-members.mjs';
import { createSprintNotices, NOTICES_FILENAME } from '../../src/supervisor/sprint-notices.mjs';
import { RUN_END_NAMESPACE } from '../../fleet-sprint/sprint-events.mjs';
import { getTerminalRunStatePath } from '@apralabs/apra-fleet-workflow/viewer/run-state-paths';
import { startFakeFleetServer } from './fake-fleet-server.mjs';

export const RESERVED_AT = '2026-07-18T00:00:00.000Z';
/** The time limit covers the connection too: generous, as a missed message is never sent again. */
export const NOTIFY = {
    message_member: 'operator-1', timeout_s: 30,
    email: { from: 'sprint@example.com', to: 'ops@example.com' },
};
export const SERVICE_URL = 'http://127.0.0.1:8787';

// Built by concatenation so that secret scanners do not flag the tests.
export const TOKEN = 'gh' + 'p_' + 'Qz7Lm2Xv'.repeat(5).slice(0, 36);
export const TOKEN_PART = 'Qz7Lm2X';

/** The saved state of a run, as the viewer leaves it in old_runs/. */
export const savedRun = (runEnd, rest = {}) => ({
    status: 'failed', terminalReason: 'x', result: null, ...rest,
    extensions: { ...(rest.extensions ?? {}), ...(runEnd ? { [RUN_END_NAMESPACE]: runEnd } : {}) },
});

/** A reservation the supervisor has to report. */
export const reservation = (over = {}) => ({
    members: ['alice'], issueRoots: ['bd-1', 'bd-2'], branch: 'feat/x', base: 'main', childPid: 4242,
    supervised: true, decisionNotify: NOTIFY, ...over,
});

export async function until(what, cond, ms = 10_000) {
    const end = Date.now() + ms;
    while (!cond()) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await new Promise((r) => { setTimeout(r, 5); });
    }
}

/**
 * @param {{ after: Function }} t the test context: everything is removed after the test
 * @param {{ hold?: Function, respond?: Function }} [fleetOpts] of the fake fleet server
 */
export async function createNoticesRig(t, fleetOpts = {}) {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sprint-notices-'));
    const fleet = await startFakeFleetServer({ dataDir: path.join(dir, 'fleet'), members: ['alice'], ...fleetOpts });
    const env = { APRA_FLEET_DATA_DIR: dir };
    const booted = [];
    t.after(async () => {
        for (const s of booted) { await s.watchdog.stop(); await s.notices.stop(); }
        await fleet.close();
        await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    const logs = [];
    const logger = { log: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(`ERROR ${a.join(' ')}`) };
    const rig = {
        dir, fleet, env, logs,
        noticesFile: path.join(dir, NOTICES_FILENAME),
        /** Everything sent so far: [channel, arguments]. Sends are never waited for, so settle() first. */
        sent: () => [
            ...fleet.calls('send_message').map((c) => ['message', c.args]),
            ...fleet.calls('send_email').map((c) => ['email', c.args]),
        ],
        /** Only for checks of the record file itself. */
        records: async () => JSON.parse(await fsp.readFile(path.join(dir, NOTICES_FILENAME), 'utf-8')).records,
        async saveState(sprintId, state) {
            const file = getTerminalRunStatePath(sprintId, env);
            await fsp.mkdir(path.dirname(file), { recursive: true });
            await fsp.writeFile(file, JSON.stringify({ runId: sprintId, ...state }));
        },
        /**
         * One supervisor process over the data directory. `alive` holds the
         * pids that still run; `wrap` replaces the notices object the others
         * get. `pass()` is a watchdog pass with all its sends.
         */
        async boot({ alive = new Set(), noticesEnv = {}, runStateEnv = env, fs, wrap = (n) => n, hooks = {}, now = () => RESERVED_AT, spawn, createFleetApi, renameRetry } = {}) {
            const ledger = createLedger({ filePath: path.join(dir, LEDGER_FILENAME), now });
            await ledger.start();
            const history = createHistory({ filePath: path.join(dir, HISTORY_FILENAME), now });
            const notices = wrap(createSprintNotices({
                dataDir: dir, serviceUrl: SERVICE_URL, env: noticesEnv, runStateEnv, logger, now, fs, renameRetry,
                stopWaitMs: 60_000,
                isHeld: (id) => ledger.get(id) !== undefined,
                createFleetApi: createFleetApi ?? (() => createFleetNotifyApi({ resolveConnection: async () => ({ mode: 'http', url: fleet.url }) })),
            }));
            await notices.start();
            const watchdog = createWatchdog({
                ledger, history, env, logger, resolvePort: () => undefined,
                isChildAlive: (pid) => alive.has(pid), probeHttp: async () => true, probePauseState: async () => null,
                recordTerminalError: () => {}, setIntervalFn: () => 1, clearIntervalFn: () => {},
                notices,
            });
            const killed = [];
            const reconciler = createReconciler({
                ledger, history, logger, now,
                isPidAlive: (pid) => alive.has(pid),
                killPid: async (pid) => { killed.push(pid); await hooks.onKill?.(pid); alive.delete(pid); return true; },
                readTerminalState: (entry) => defaultHasTerminalState(entry.sprintId, entry.branch ?? null, env, entry.reservedAt),
                notices,
            });
            let pid = 7000;
            const spawner = createSpawner({
                basePort: 9300, isPortAvailable: async () => true, dataDir: dir, logger,
                spawn: spawn ?? (() => ({ pid: pid++, once() { return this; }, unref() {} })),
            });
            const controller = createSprintController({
                ledger, history, spawner, notices,
                listMembers: () => ({ members: [] }), getBacklog: () => ({ tasks: [] }),
                proxySummary: async () => ({}), proxyState: async () => ({}),
            });
            const supervisor = {
                ledger, history, notices, watchdog, reconciler, controller, alive, killed,
                pass: async () => { await watchdog.classifyAll(); await notices.stop(); },
                /** The start-up order of bin/serve.mjs: a watchdog pass, then reconcile(). Waits for no message. */
                startUp: async () => {
                    await watchdog.start();
                    await history.start();
                    await reconciler.reconcile();
                },
            };
            booted.push(supervisor);
            return supervisor;
        },
    };
    return rig;
}
