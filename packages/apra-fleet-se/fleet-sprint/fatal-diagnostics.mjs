// Fatal-diagnostics guard and the terminal-state Dolt-conflict classification
// helpers, extracted out of runner.js (apra-fleet-3swo.6.16); runner.js
// re-exports every symbol it previously exported from this region, so
// existing importers of fleet-sprint/runner.js resolve unchanged.
import { DoltDivergedError, SprintBlockedOnOperatorError, BLOCKED_ON_OPERATOR_TERMINAL_REASON } from './errors.mjs';

// ---------------------------------------------------------------------------
// Fatal-diagnostics guard
// ---------------------------------------------------------------------------
//
// main()'s try/catch around runSprintCycle() only ever sees errors that
// propagate up an AWAITED call chain: it can never see a promise that rejects
// with nothing awaiting it, or a synchronous throw that escapes every awaited
// frame. Without this guard such a failure ends the run with no usable signal.
// The guard makes it observable: an explicit [FATAL] line (cause + the last
// phase this run entered) through the run's own log(), plus a best-effort
// publishState('terminal', ...) so a watchdog, dashboard, or human sees a real
// lastError instead of state frozen mid-run with no explanation.
//
// It deliberately does not attempt to recover or continue -- by the time either
// process-level event fires the process's control flow is in an unspecified
// state.
//
// BROKEN OUTPUT PIPE (apra-fleet-81w2.1). log() ends in a console write to the
// process's own stdout/stderr. When that output is a pipe whose reader is gone
// (the parent test runner or supervisor died), the write fails with EPIPE --
// on macOS pipe writes are asynchronous, so the failure arrives later as an
// unhandled stream 'error' event, i.e. as an uncaughtException routed back
// into this very handler. Logging THAT error wrote to the same dead pipe and
// raised the next EPIPE: a self-feeding loop, driven from the immediate queue,
// that pinned a CPU at 100% for hours (observed as
// test/phase-sequence-order.test.mjs running for 25h after its parent went
// away). Node's stdio sockets cannot be destroyed, so the stream still reads
// writable after the EPIPE; the error itself is the only reliable signal.
//
// So a broken-output write error is logged at most ONCE per guard (enough to
// name it when some other pipe broke and the output is still alive) and is
// never published as a terminal sprint failure -- the sprint itself has not
// failed, and it carries on (or ends) normally. Every later one is dropped,
// which is what breaks the loop.
/**
 * True when `err` is a pipe/stream write failure (EPIPE on write, or a write
 * to a destroyed stream) -- the error a console write to a dead stdout/stderr
 * raises, which this guard must not answer with another write.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isBrokenOutputPipeError(err) {
    if (!err || typeof err !== 'object') return false;
    return (err.code === 'EPIPE' && err.syscall === 'write') || err.code === 'ERR_STREAM_DESTROYED';
}

/**
 * @param {{ log?: (msg: string) => void, publishState?: (namespace: string, data: any) => void, phaseOf?: () => string|null, kbWorkOf?: () => ({ warnPending?: () => void }|null|undefined) }} deps
 * @returns {(() => void) & { survivedError: () => ({ message: string }|null) }}
 *   uninstall() -- removes both listeners. uninstall.survivedError() is the
 *   last error the handlers logged while the run went on, or null. The
 *   handlers send no notification: the code that ends the run does.
 */
export function installFatalDiagnosticsGuard(deps = {}) {
    const log = typeof deps.log === 'function' ? deps.log : () => {};
    const publishState = typeof deps.publishState === 'function' ? deps.publishState : null;
    const phaseOf = typeof deps.phaseOf === 'function' ? deps.phaseOf : () => null;
    const kbWorkOf = typeof deps.kbWorkOf === 'function' ? deps.kbWorkOf : () => null;
    let brokenOutputReported = false;
    let survived = null;

    const handle = (kind) => (err) => {
        // A dead output channel: report it once, never again (each report is a
        // write that can raise the same error -- see BROKEN OUTPUT PIPE above),
        // and never as a sprint failure.
        if (isBrokenOutputPipeError(err)) {
            if (brokenOutputReported) return;
            brokenOutputReported = true;
            log(`[WARN] ${kind}: output write failed (${err.code}${err.syscall ? ` on ${err.syscall}` : ''}): ` +
                `${err.message || String(err)} -- later output write failures are not logged`);
            return;
        }
        const message = (err && err.message) || String(err);
        const stack = (err && err.stack) || null;
        survived = { message };
        const phase = phaseOf();
        log(`[FATAL] ${kind} (last known phase: ${phase ?? 'unknown'}): ${message}${stack ? `\n${stack}` : ''}`);
        // Held KB writes would otherwise vanish with the process: list them
        // (idempotent -- a no-op when already reported). Never throws.
        try {
            const kbWork = kbWorkOf();
            if (kbWork && typeof kbWork.warnPending === 'function') kbWork.warnPending();
        } catch (warnErr) {
            log(`[FATAL] ${kind}: failed to report held KB writes: ${(warnErr && warnErr.message) || warnErr}`);
        }
        if (publishState) {
            try {
                publishState('terminal', {
                    verdict: 'ABORTED',
                    failed: true,
                    terminalReason: kind,
                    lastError: { message, stack, phase, kind, at: new Date().toISOString() },
                });
            } catch (publishErr) {
                // Diagnostics reporting itself must never crash harder than the
                // failure it is trying to record -- log and move on.
                log(`[FATAL] ${kind}: failed to persist terminal error state: ${(publishErr && publishErr.message) || publishErr}`);
            }
        }
    };

    const onUnhandledRejection = handle('unhandledRejection');
    const onUncaughtException = handle('uncaughtException');
    process.on('unhandledRejection', onUnhandledRejection);
    process.on('uncaughtException', onUncaughtException);

    const uninstall = () => {
        process.off('unhandledRejection', onUnhandledRejection);
        process.off('uncaughtException', onUncaughtException);
    };
    uninstall.survivedError = () => survived;
    return uninstall;
}

// ---------------------------------------------------------------------------
// Classify an unmergeable Dolt conflict as its own terminal state
// (BEADS_SYNC_CONFLICT), not the generic wrapper/UNKNOWN bucket -- and
// best-effort carry forward the raw conflict diagnostics an operator would
// otherwise have to re-derive by hand.
// ---------------------------------------------------------------------------

/**
 * Walks a thrown error's `.cause` chain (bounded, so a pathological circular
 * cause can never loop forever) looking for a DoltDivergedError -- either
 * the error itself, or wrapped one level down inside a PostDispatchSyncError
 * (withGitSync's post-dispatch D-push bracket wraps a diverged sync failure
 * this way; see PostDispatchSyncError's own doc comment in errors.mjs). A
 * plain `bd dolt pull` divergence (preflightBeadsHealthGate / doltPullBefore,
 * before any dispatch ever ran) throws DoltDivergedError directly, with no
 * wrapper -- also matched here.
 * @param {unknown} err
 * @returns {import('./errors.mjs').DoltDivergedError|null}
 */
export function findDoltDivergedCause(err) {
    let cur = err;
    for (let depth = 0; cur && depth < 5; depth += 1) {
        if (cur instanceof DoltDivergedError) return cur;
        cur = cur.cause;
    }
    return null;
}

/**
 * The terminal-state `terminalReason` main()'s typed-abort catch persists. A
 * genuinely unmergeable Dolt conflict -- surfaced either directly (a
 * pre-dispatch `bd dolt pull` divergence) or wrapped inside a
 * PostDispatchSyncError (a D-push divergence discovered AFTER a dispatch
 * already completed) -- is reported as the distinct 'BEADS_SYNC_CONFLICT', so
 * the supervisor/dashboard shows "beads sync conflict, needs operator
 * resolution" instead of collapsing it into the same generic bucket as every
 * other termination reason. Every other error keeps the
 * `err.code || err.name || 'UNKNOWN_ABORT'` behavior.
 * @param {unknown} err
 * @returns {string}
 */
export function resolveTerminalReason(err) {
    if (findDoltDivergedCause(err)) return 'BEADS_SYNC_CONFLICT';
    // Waiting on an operator answer is its own state: never a plan rejection
    // or a crash, and never a deterministic-and-unaddressed relaunch gate.
    if (err instanceof SprintBlockedOnOperatorError) return BLOCKED_ON_OPERATOR_TERMINAL_REASON;
    return (err && (err.code || err.name)) || 'UNKNOWN_ABORT';
}

/**
 * Best-effort diagnostics for a BEADS_SYNC_CONFLICT terminal state -- the raw
 * `bd dolt pull`/`bd dolt push` stderr
 * (DoltDivergedError.doltOutput) that proved the divergence, captured at the
 * moment `runDoltStep()` observed the failure (i.e. BEFORE any later `bd`
 * invocation's own safe-abort/cleanup could discard whatever state it was
 * describing) and carried on the error object ever since. This is pure
 * plumbing of already-captured data through to the terminal state -- no new
 * `bd`/SQL command is issued here -- so a human resolving the conflict later
 * starts with the actual rejection text in hand instead of having to
 * reproduce it by re-running `bd dolt pull`/`dolt merge --no-commit`
 * themselves. Returns `null` (never throws) when `err` carries no
 * DoltDivergedError cause.
 * @param {unknown} err
 * @returns {{ member: string|null, operation: string|null, doltOutput: string|null }|null}
 */
export function captureDoltConflictDump(err) {
    const diverged = findDoltDivergedCause(err);
    if (!diverged) return null;
    return {
        member: diverged.member ?? null,
        operation: diverged.operation ?? null,
        doltOutput: diverged.doltOutput ?? null,
    };
}
