#!/usr/bin/env node
// Single source of truth for `npm test`: runs vitest plus every workspace
// package's own test suite (apra-fleet-client, apra-fleet-workflow,
// apra-fleet-se, apra-fleet-gateway) and apra-pm (not an npm workspace) unconditionally, each
// exactly once -- unlike `vitest run && npm test --workspace=...`, a failure
// (including a flaky, unrelated one) in one suite no longer silently skips
// the rest. CI's "Run tests" step is just `npm test`; do not add separate
// workflow steps that re-run any of these suites. Exits non-zero if any
// suite failed.
//
// Which files run is decided by the test lane (APRA_TEST_LANE=core|full,
// default core) and optional shard (APRA_TEST_SHARD=i/n), both defined in
// scripts/test-lanes.mjs.
//
// apra-fleet-qe83.3: bounded by a wall-clock timeout per suite (default 20
// minutes on POSIX, 25 minutes on Windows, override with APRA_TEST_TIMEOUT_MS) so a hung suite (e.g. a
// vitest run that never exits -- the linked bug, observed on Windows) cannot
// hold a dispatch open indefinitely. The suite list itself is overridable
// via APRA_TEST_SUITES_JSON (a JSON array of {name, cmd, args}) purely so
// tests/run-all-tests-timeout.test.ts can drive this exact runner against a
// deterministic stub suite instead of the real (multi-minute) suites.
// Default behaviour for both is unchanged when the env vars are unset.
//
// Why this uses async spawn() instead of spawnSync's own `timeout` option:
// spawnSync's built-in timeout only ever signals the IMMEDIATE child -- on
// Windows that is cmd.exe (required for shell:true below) or npm.cmd,
// neither of which forwards a kill signal to what THEY spawn in turn (npm ->
// node -> vitest -> worker processes). Killing just that top process leaves
// the rest of the tree running, which is exactly the bug this exists to fix.
// Reaching the whole tree needs a *live* pid to hand to `taskkill /T` (or a
// POSIX process group to signal) WHILE the child is still running -- and a
// fully synchronous spawnSync blocks this script until the child has
// already exited, so it can never intervene mid-wait. Async spawn() plus a
// manual timer (below) is watched concurrently instead.

import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { ensureTestSandbox } from './test-sandbox.mjs';
import { reapLeakedMsys, reapLeftoverChildren, reapAndCleanup } from './msys-leak-guard.mjs';
import { resolveLane, resolveShard, fullLaneExtraSuites, suitesForShard, vitestLaneExcludes } from './test-lanes.mjs';

// Every suite (and every process it spawns) runs against a per-run temp
// HOME/USERPROFILE/APRA_FLEET_DATA_DIR/TMP and refuses the real profile -- see
// scripts/test-sandbox.mjs. Removed at the end, after the Git Bash leak guard
// (scripts/msys-leak-guard.mjs) has reported (on CI: killed) the MSYS
// processes the run left behind; kept, and the run failed, while Git Bash
// /tmp still maps into it.
const testSandbox = ensureTestSandbox(process.env);
const runStartMs = Date.now();
let sandboxFinished = false;
// Set once a suite timed out: its tree was already killed with it, and the
// run fails anyway, so the guard runs in its quick form (scripts/msys-leak-guard.mjs
// reapAndCleanup: no process-table scan, /tmp probe bounded to 2 s).
let anyTimedOut = false;
const finishSandbox = (quick = anyTimedOut) => {
    sandboxFinished = true;
    return reapAndCleanup({ sandbox: testSandbox, sinceMs: runStartMs, label: 'the test run', quick });
};
// Signal and forced-exit paths: quick guard, then clean up.
process.on('exit', () => { if (!sandboxFinished) finishSandbox(true); });

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const isWindows = process.platform === 'win32';

const DEFAULT_TIMEOUT_MS = isWindows ? 25 * 60 * 1000 : 20 * 60 * 1000;
const timeoutMs = (() => {
    const raw = Number(process.env.APRA_TEST_TIMEOUT_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_MS;
})();

const defaultSuites = [
    { name: 'vitest', cmd: npmCmd, args: ['exec', '--', 'vitest', 'run'] },
    { name: 'apra-fleet-client', cmd: npmCmd, args: ['test', '--workspace=@apralabs/apra-fleet-client'] },
    { name: 'apra-fleet-workflow', cmd: npmCmd, args: ['test', '--workspace=@apralabs/apra-fleet-workflow'] },
    { name: 'apra-fleet-se', cmd: npmCmd, args: ['test', '--workspace=@apralabs/apra-fleet-se'], shardOne: true },
    { name: 'apra-fleet-gateway', cmd: npmCmd, args: ['test', '--workspace=@apralabs/apra-fleet-gateway'] },
    // packages/apra-fleet-se/apra-pm is NOT an npm workspace, so it is
    // otherwise unreached by any --workspace(s) invocation above.
    { name: 'apra-pm', cmd: npmCmd, args: ['test', '--prefix', 'packages/apra-fleet-se/apra-pm'] },
];

// Lane (APRA_TEST_LANE) and shard (APRA_TEST_SHARD) selection: see
// scripts/test-lanes.mjs. The lane reaches vitest.config.ts and
// packages/apra-fleet-se/scripts/run-tests.mjs through the inherited env.
const lane = resolveLane(process.env);
const shard = resolveShard(process.env);
const laneSuites = lane === 'full'
    ? [...defaultSuites, ...fullLaneExtraSuites(process.platform).map((s) => ({ ...s, shardOne: true }))]
    : defaultSuites;
const suites = process.env.APRA_TEST_SUITES_JSON
    ? JSON.parse(process.env.APRA_TEST_SUITES_JSON)
    : suitesForShard(laneSuites, shard);
if (suites.length === 0) {
    console.error('\n> the test lane and shard select no suite: nothing would run\n');
    process.exit(1);
}
{
    const left = vitestLaneExcludes({ lane, platform: process.platform, root: path.join(import.meta.dirname, '..') }).length;
    console.log(
        `\n> test lane: ${lane}${shard ? `, shard ${shard.index}/${shard.count}` : ''} on ${process.platform}` +
        (lane === 'core'
            ? ` -- leaves ${left} vitest file(s) and the apra-fleet-se real bd/git/repo files to the full lane;` +
              ' run APRA_TEST_LANE=full npm test to include them'
            : ' -- every test file') +
        `\n> suites: ${suites.map((s) => s.name).join(', ')}\n`,
    );
}

// apra-fleet-qe83.4: test-only escape hatch that makes killTree()/child.kill()
// no-ops, so a test can simulate "taskkill is unavailable/denied, or the
// POSIX group kill fails for both -pid and pid" without needing a real
// unkillable process (SIGKILL cannot be ignored on POSIX, so that failure
// mode can only be reproduced by disabling the kill calls themselves).
// Unset/unequal to '1' in production -- this branch is never taken there.
const simulateUnkillable = process.env.APRA_TEST_SIMULATE_KILL_FAILURE === '1';

/** Best-effort kill of the whole descendant tree rooted at `pid`. */
function killTree(pid) {
    if (!pid || simulateUnkillable) return;
    if (isWindows) {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    } else {
        try {
            // Negative pid signals the whole process group -- see the
            // `detached: true` note below for why that reaches every
            // descendant, not just the immediate child.
            process.kill(-pid, 'SIGKILL');
        } catch {
            // Already gone, or (unexpectedly) never got its own group --
            // fall back to a direct kill of just the pid we have.
            try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
        }
    }
}

// apra-fleet-qe83.4: grace window between the belt-and-braces child.kill()
// below and the forced process.exit() -- long enough for a real 'exit' event
// to arrive if the kill actually landed, short enough to keep the runner from
// hanging past its own bound. Overridable purely so the reproduction test
// does not need to wait out the production default.
const FORCE_EXIT_GRACE_MS = (() => {
    const raw = Number(process.env.APRA_TEST_FORCE_EXIT_GRACE_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : 5_000;
})();

// apra-fleet-qe83.3.2 rework: grace window between the POSIX-only SIGTERM
// broadcast below and the unconditional hard kill that follows it --
// overridable so the reproduction test does not need to wait out the
// production default. See the timer callback in runBounded() for why this
// soft phase exists at all (a nested detached grandchild that a bare SIGKILL
// of this child's own group cannot reach).
const SOFT_KILL_GRACE_MS = (() => {
    const raw = Number(process.env.APRA_TEST_SOFT_KILL_GRACE_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : 2_000;
})();

// apra-fleet-qe83.3.2 rework: the currently-running suite's child, tracked so
// a signal delivered to THIS process (not just our own timeout) can still
// reach it. On POSIX, `detached: true` below deliberately takes the child
// (and the shell it wraps) OUT of this process's own foreground process
// group -- necessary so this script's own `kill(-pid)` can reach every
// descendant, but it also means a terminal SIGINT (Ctrl-C) or a SIGTERM sent
// to just this process (e.g. by whatever dispatched `npm test`) no longer
// reaches that detached group on its own: it would kill this wrapper and
// silently orphan the still-running suite, still holding stdio open --
// exactly the pipe-hold bug this whole runner exists to prevent, one level
// up. Trap both signals here and tree-kill the live child before exiting.
let currentChild = null;
let signalHandled = false;
// apra-fleet-qe83.3.2 rework (round 3 fix): true from the instant a
// terminating signal is handled until process exit. Without this, the
// group SIGTERM sent below normally kills the running suite well inside
// SOFT_KILL_GRACE_MS -- its 'exit' event fires, finish() resolves, and the
// suite loop's `await runBounded(suite)` returns with nothing stopping it
// from launching the NEXT suite before the deferred hard-kill timer below
// even runs. That next suite's whole tree (and its own detached
// grandchildren, e.g. run-tests.mjs's `node --test` child) is then never
// targeted by this signal at all -- only the stale `currentChild` binding
// the timer captures is, orphaning the new suite with stdio still
// inherited: the exact pipe-hold bug this runner exists to prevent, one
// suite later. Both the suite loop and runBounded() check this flag before
// starting anything new.
let terminating = false;
// apra-fleet-qe83.3.5.3.1: true once the POSIX branch of
// handleTerminatingSignal() has armed its deferred hard-kill timer. That
// timer owns the process exit from that moment on -- see the trailing
// process.exit() at the bottom of this file for why letting the suite loop
// exit first orphans a SIGTERM-ignoring suite process.
let deferredExitPending = false;

function handleTerminatingSignal(signal) {
    // A second Ctrl-C (or another signal) during the grace window below
    // must not re-enter this whole dance -- exit immediately instead of
    // re-arming a new soft-kill timer on top of the first one.
    if (signalHandled) {
        console.error(`\n> received a second ${signal} -- exiting immediately\n`);
        process.exit(1);
    }
    signalHandled = true;
    terminating = true;
    console.error(`\n> received ${signal} -- killing the current suite's child tree before exiting\n`);
    const pid = currentChild && currentChild.pid;
    if (!pid) {
        process.exit(1);
        return;
    }
    if (isWindows || simulateUnkillable) {
        killTree(pid);
        if (!simulateUnkillable) {
            try { currentChild.kill('SIGKILL'); } catch { /* already gone */ }
        }
        process.exit(1);
        return;
    }
    // POSIX: same two-phase cascade as the timeout path in runBounded()
    // below -- broadcast SIGTERM to the whole group first so a nested
    // runner (run-tests.mjs's own detached `node --test` child) gets a
    // chance to trap it and reap its own disjoint group, THEN escalate to
    // the hard kill. Deferring process.exit() into the timer (instead of
    // calling it synchronously here) is what gives that grace window any
    // effect -- an immediate exit would race it exactly like the bare
    // SIGKILL-the-group path this is replacing.
    try { process.kill(-pid, 'SIGTERM'); } catch { /* already gone or no group */ }
    // apra-fleet-qe83.3.5.3.1: from here on this process must NOT exit
    // through the trailing `process.exit()` at the bottom of this file --
    // the deferred timer below owns the exit, because the immediate child
    // exiting is exactly the case where a SIGTERM-ignoring descendant is
    // still alive and has not been hard-killed yet.
    deferredExitPending = true;
    setTimeout(() => {
        // apra-fleet-qe83.3.5.3.1: kill the group captured AT SIGNAL TIME
        // (`pid`), not only a still-live `currentChild`. The previous
        // version re-read currentChild and did its kill solely inside an
        // `if (livePid)` guard; on ubuntu the IMMEDIATE child (the
        // shell:true wrapper) takes the default SIGTERM action and dies
        // while the node suite it wrapped (which traps SIGTERM) survives,
        // so finish() has already nulled currentChild and that guard
        // skipped the kill entirely, orphaning the survivor.
        // Killing `-pid` is still correct after the group LEADER has
        // exited: a process group outlives its leader as long as any
        // member remains, so the surviving descendant is still reachable
        // by that pgid. `terminating` keeps the suite loop from starting a
        // new suite in this window, so `pid` cannot refer to a suite other
        // than the one that was running when the signal arrived.
        killTree(pid);
        const liveChild = currentChild;
        if (liveChild && liveChild.pid) {
            // Still also reap whatever is live right now -- cheap, and it
            // covers a child that somehow ended up outside `pid`'s group.
            killTree(liveChild.pid);
            try { liveChild.kill('SIGKILL'); } catch { /* already gone */ }
        }
        process.exit(1);
    }, SOFT_KILL_GRACE_MS);
}
process.on('SIGINT', () => handleTerminatingSignal('SIGINT'));
process.on('SIGTERM', () => handleTerminatingSignal('SIGTERM'));

/**
 * Runs one suite with a wall-clock bound, killing the whole child tree if it
 * is exceeded. Resolves with a spawnSync-shaped result ({ status, timedOut })
 * so the calling loop below barely differs from a plain spawnSync call.
 */
function runBounded(suite) {
    return new Promise(resolve => {
        // apra-fleet-qe83.3.2 rework (round 3 fix): a terminating signal can
        // land in the brief window between the suite loop's `terminating`
        // check and this call actually spawning -- refuse to start a new
        // suite tree here too, so there is no gap where a signal handled
        // just before this executes still results in an orphaned spawn.
        if (terminating) {
            resolve({ status: 1, timedOut: false });
            return;
        }
        // shell: true is required on Windows: Node refuses to spawn a
        // .cmd/.bat file directly (EINVAL) since the CVE-2024-27980 fix --
        // npm ships as npm.cmd there. Harmless on POSIX where cmd is plain
        // 'npm'. detached: true on POSIX makes the child (there, the shell
        // wrapper shell:true spawns) its own process-group leader, so
        // `kill(-pid)` reaches every descendant it launches; Windows has no
        // equivalent spawn-time option, hence taskkill /T above instead.
        const child = spawn(suite.cmd, suite.args, {
            stdio: 'inherit',
            shell: true,
            windowsHide: true,
            detached: !isWindows,
        });
        currentChild = child;

        let timedOut = false;
        let settled = false;
        let forceExitTimer = null;
        let softKillTimer = null;

        // Belt-and-braces hard kill: killTree is best-effort, and if it
        // doesn't reap the child (taskkill unavailable/denied, or the POSIX
        // group kill fails for both -pid and pid), the child's 'exit' event
        // never fires -- so also send SIGKILL directly, and start a short
        // secondary timer that force-exits this process if the child still
        // has not gone away. Without this, the runner hangs forever, which
        // is the exact failure the bound exists to remove.
        const hardKill = () => {
            killTree(child.pid);
            if (!simulateUnkillable) {
                try { child.kill('SIGKILL'); } catch { /* already gone */ }
            }
            forceExitTimer = setTimeout(() => {
                if (settled) return;
                console.error(`\n> ${suite.name} suite did not exit after being killed -- forcing process exit\n`);
                process.exit(1);
            }, FORCE_EXIT_GRACE_MS);
        };

        const timer = setTimeout(() => {
            timedOut = true;
            if (isWindows || simulateUnkillable) {
                // Windows: taskkill /T /F (inside killTree, called by
                // hardKill) walks the intact PPID tree in one shot --
                // nothing here ever detaches into its own session, so there
                // is no nested group for a soft phase to protect.
                // simulateUnkillable: the whole point of that escape hatch
                // is to prove the FORCE-EXIT backstop fires when every kill
                // is a no-op -- adding an extra soft-kill wait here would
                // only push that reproduction closer to its own outer test
                // deadline for no benefit.
                hardKill();
                return;
            }
            // POSIX only: a suite can itself be (or spawn) a nested bounded
            // runner that detaches ITS OWN child into a second, disjoint
            // process group -- packages/apra-fleet-se/scripts/run-tests.mjs
            // does exactly this for its `node --test` child, so that ITS OWN
            // killTree(-pid) can reach a grandchild tree. A bare
            // `process.kill(-child.pid, 'SIGKILL')` (inside killTree) only
            // reaches processes still inside THIS child's group -- it never
            // reaches that disjoint nested group, orphaning it still holding
            // this dispatch's stdout/stderr pipe open (the exact recorded
            // 45-minute pipe-hold bug, reintroduced on POSIX by the nested
            // npm test --workspace=... -> run-tests.mjs -> node --test path).
            // Broadcast SIGTERM to the whole group first and give any nested
            // runner inside it a grace window to trap it and reap its OWN
            // detached child before this group disappears (see run-tests.mjs's
            // own SIGTERM handler), THEN escalate to the unconditional hard
            // kill below as a backstop for suites with no such trap.
            try { process.kill(-child.pid, 'SIGTERM'); } catch { /* already gone or no group */ }
            softKillTimer = setTimeout(hardKill, SOFT_KILL_GRACE_MS);
        }, timeoutMs);

        const finish = (result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (softKillTimer) clearTimeout(softKillTimer);
            if (forceExitTimer) clearTimeout(forceExitTimer);
            if (currentChild === child) currentChild = null;
            resolve(result);
        };

        child.on('exit', (code) => {
            finish({ status: timedOut ? null : code, timedOut });
        });
        child.on('error', (err) => {
            console.error(`\n> ${suite.name} suite errored: ${err.message}\n`);
            finish({ status: 1, timedOut });
        });
    });
}

let failed = false;
for (const suite of suites) {
    // apra-fleet-qe83.3.2 rework (round 3 fix): a terminating signal handled
    // while the previous suite's own 'exit' event resolved runBounded()
    // must stop this loop from launching the next suite -- see the
    // `terminating` flag's comment above for why launching it here would
    // orphan it outside the signal's own kill cascade.
    if (terminating) break;
    console.log(`\n> running ${suite.name} suite...\n`);
    const result = await runBounded(suite);
    if (terminating) break;
    if (result.timedOut) {
        failed = true;
        anyTimedOut = true;
        console.error(`\n> ${suite.name} suite TIMED OUT after ${timeoutMs}ms and was killed\n`);
    } else if (result.status !== 0) {
        failed = true;
        console.error(`\n> ${suite.name} suite FAILED (exit ${result.status})\n`);
    }
    // Windows: a Git Bash process still alive after its suite is a test bug
    // (see scripts/msys-leak-guard.mjs); it fails the run, named. Skipped for a
    // timed-out suite (its tree was just killed; the run already fails).
    const guard = result.timedOut ? { leaks: [] }
        : reapLeakedMsys({ sinceMs: runStartMs, marker: path.basename(testSandbox.root), label: `the ${suite.name} suite` });
    if (guard.leaks.length) {
        failed = true;
        console.error(`\n> ${suite.name} suite FAILED the Git Bash leak guard\n`);
    }
    // Windows CI: also kill node/PowerShell/cmd processes the suite left
    // behind (only ones attributed to this run), so the next suite does not
    // start on a loaded machine. Reported, never a failure.
    if (!result.timedOut) reapLeftoverChildren({ sinceMs: runStartMs, marker: path.basename(testSandbox.root), label: `the ${suite.name} suite` });
}

// apra-fleet-qe83.3.5.1: an outer terminating signal must always end this
// runner with a non-zero exit, even when the group SIGTERM above reaps the
// running suite fast enough for the suite loop's `if (terminating) break`
// guards to fire BEFORE the deferred hard-kill timer in
// handleTerminatingSignal() gets a chance to call its own process.exit(1).
// Without `|| terminating` here, that race made this line run first with
// `failed` still false, exiting 0 on a signal-driven shutdown. If the timer
// wins the race instead, this line never runs at all (the timer's own
// process.exit(1) already ended the process) -- both orderings now agree.
// apra-fleet-qe83.3.5.3.1: when the POSIX signal path has armed its
// deferred hard-kill timer, this line must NOT run. The group SIGTERM
// broadcast in handleTerminatingSignal() reaps the immediate child (the
// shell:true wrapper) almost immediately even when the node suite it
// wrapped ignores SIGTERM: child 'exit' fires, finish() resolves
// runBounded(), the loop's `if (terminating) break` fires, and this line
// would end the runner within milliseconds of the signal -- before the
// SOFT_KILL_GRACE_MS timer that carries the only SIGKILL (which cannot be
// ignored) ever gets to run, leaving that suite process alive and orphaned.
// Falling through instead keeps the process alive on nothing but that
// pending timer, which exits 1 as soon as it has hard-killed the tree.
if (!deferredExitPending) {
    // End of the run: Git Bash /tmp still mapping into the run's temp dir means
    // an MSYS process the run started is alive (scripts/msys-leak-guard.mjs).
    const end = finishSandbox();
    if (end.leaks.length || end.mapped) {
        failed = true;
        console.error('\n> the test run FAILED the Git Bash leak guard\n');
    }
    process.exit(failed || terminating ? 1 : 0);
}
