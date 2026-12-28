// The supervisor's backlog export for the cloud device sync.
//
// When the fleet server of this computer has cloud device sync on (the device
// is joined AND cloud.deviceSync is on), it keeps the cloud outbox switch
// (cloud-outbox.mjs). While that switch exists the supervisor keeps a full
// `bd export` of its backlog clone in the outbox, kind `backlog`, and the
// fleet server uploads it instead of running bd in a clone that a sprint
// uses. Without the switch nothing here runs a command or writes a file.
//
// When the export is written:
//   * a few seconds after a sprint releases the dolt push mutex (the sprint
//     has just pushed its beads), when the refreshed beads view shows that the
//     backlog changed since the last export;
//   * once more when a sprint ends (forced, even when nothing changed);
//   * when the fleet server asks (POST /api/cloud-backlog-export/refresh, its
//     periodic check);
//   * whenever the switch is there and the export file is not.
// A round that can not run (the beads lock or the view is busy, the export
// failed) leaves the export OWED: it is tried again with a bounded backoff
// until it is written, so the last change of a sprint does not wait for the
// fleet server's periodic check. An export stopped at its time limit pauses
// the exports for a time that doubles, so a backlog too large for the limit
// does not keep taking the beads lock from the sprints.
//
// The file: the first line is a header (JSON, _type fleet-backlog-export) with
// the clone, the export time, the time the view last confirmed the clone
// current, the remote tip, bd's version and the issue prefix; then the
// unchanged `bd export` lines (issues only: no memories, no infrastructure
// beads; never --all). Its name is backlog/<clone key>.jsonl, the key a hash
// of the clone's folder (backlogExportName). The outbox writes it to a
// temporary name and renames it, owner-only, with the switch checked before
// and after the rename.

import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { resolveWindowsBdCommand } from './lib/exec-bd.mjs';
import { createCloudOutbox } from './cloud-outbox.mjs';

/** The outbox kind of the backlog export. */
export const BACKLOG_EXPORT_KIND = 'backlog';
export const BACKLOG_EXPORT_HEADER_TYPE = 'fleet-backlog-export';
export const BACKLOG_EXPORT_SCHEMA = 1;

/** The wait after a trigger, so that close pushes end up in one export. */
export const DEFAULT_EXPORT_DELAY_MS = 3_000;
/** Backoff of a busy or failed round: first, then doubled up to the cap. */
export const DEFAULT_RETRY_FIRST_MS = 5_000;
export const DEFAULT_RETRY_MAX_MS = 5 * 60_000;
/** The longest one `bd export` may run (as the fleet server's own export). */
export const EXPORT_MAX_MS = 60_000;
/** The pause after an export stopped at its limit: first, then doubled up to the cap. */
export const EXPORT_PAUSE_FIRST_MS = 5 * 60_000;
export const EXPORT_PAUSE_MAX_MS = 6 * 60 * 60_000;
const SMALL_COMMAND_MAX_MS = 30_000;

/** The export's file name in the outbox: a hash of the clone folder, as the fleet server compares folders. */
export function backlogExportName(workFolder) {
    const f = String(workFolder ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
    const key = /^([A-Za-z]:|\/\/)/.test(f) ? f.toLowerCase() : f;
    return `${crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)}.jsonl`;
}

function killTree(child) {
    if (!child || typeof child.pid !== 'number') return;
    if (process.platform === 'win32') {
        try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch { /* best effort */ }
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
    } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    }
}

/** How bd is started here: no shell where it can be avoided (exec-bd.mjs resolution). */
function bdSpawnArgs(args) {
    const win = resolveWindowsBdCommand();
    if (win && win.kind === 'exe') return { file: win.path, args, shell: false };
    if (win && win.kind === 'script') return { file: process.execPath, args: [win.path, ...args], shell: false };
    // Fixed arguments only (no caller text), so the shell fallback carries no injection.
    if (process.platform === 'win32') return { file: 'bd', args, shell: true };
    return { file: 'bd', args, shell: false };
}

/**
 * Runs bd with fixed arguments in `cwd`, the whole process tree killed at
 * `maxMs`. stdout goes to `stdoutFd` when given, else it is collected.
 * @returns {Promise<{ code: number|null, stdout: string, stderr: string, timedOut: boolean }>}
 */
/** After a tree kill, how long runBd waits for the process to close before it gives up on it. */
export const KILL_GIVE_UP_MS = 10_000;

export function runBd(args, { cwd, maxMs, stdoutFd, signal, spawnFn = spawn, killFn = killTree, giveUpMs = KILL_GIVE_UP_MS } = {}) {
    return new Promise((resolve) => {
        const how = bdSpawnArgs(args);
        let child;
        try {
            child = spawnFn(how.file, how.args, {
                cwd,
                shell: how.shell,
                windowsHide: true,
                detached: process.platform !== 'win32',
                stdio: ['ignore', stdoutFd === undefined ? 'pipe' : stdoutFd, 'pipe'],
            });
        } catch (err) {
            resolve({ code: null, stdout: '', stderr: String(err && err.message ? err.message : err), timedOut: false });
            return;
        }
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        if (child.stdout) child.stdout.on('data', (b) => { if (stdout.length < 1024 * 1024) stdout += b; });
        child.stderr.on('data', (b) => { if (stderr.length < 64 * 1024) stderr += b; });
        let done = false;
        let giveUp = null;
        const finish = (code, extra = '') => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (giveUp) clearTimeout(giveUp);
            signal?.removeEventListener?.('abort', onAbort);
            resolve({ code, stdout, stderr: stderr + extra, timedOut });
        };
        // A process that outlives the tree kill (a failed kill, or a child
        // that left the group) must not hold this call open: give up on it.
        const kill = () => {
            try { killFn(child); } catch { /* gone */ }
            if (!giveUp) {
                giveUp = setTimeout(() => {
                    try { child.stdout?.destroy(); child.stderr?.destroy(); } catch { /* closed */ }
                    finish(null, `\nbd did not end ${Math.round(giveUpMs / 1000)}s after it was killed; given up on`);
                }, giveUpMs);
                giveUp.unref?.();
            }
        };
        const timer = setTimeout(() => { timedOut = true; kill(); }, maxMs);
        timer.unref?.();
        // A stop of the supervisor: the whole tree goes, so no bd keeps the lock.
        const onAbort = () => kill();
        if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
        child.on('error', (err) => { stderr += String(err && err.message ? err.message : err); });
        child.on('close', (code) => finish(code));
    });
}

/** The default collaborators that touch bd and git (tests inject their own). */
export const realBacklogExportRunners = Object.freeze({
    /** Streams `bd export` after `headerLine` into `file` (created owner-only). */
    async runExport({ cwd, file, headerLine, maxMs, signal }) {
        const fd = fs.openSync(file, 'w', 0o600);
        try {
            fs.writeSync(fd, `${headerLine}\n`);
            return await runBd(['export'], { cwd, maxMs, stdoutFd: fd, signal });
        } finally {
            fs.closeSync(fd);
        }
    },
    async readPrefix(cwd) {
        const r = await runBd(['config', 'get', 'issue_prefix', '--json'], { cwd, maxMs: SMALL_COMMAND_MAX_MS });
        if (r.code !== 0) return null;
        const i = r.stdout.indexOf('{');
        try {
            const v = i >= 0 ? JSON.parse(r.stdout.slice(i)).value : null;
            return typeof v === 'string' && /^[A-Za-z0-9._-]{1,32}$/.test(v) ? v : null;
        } catch { return null; }
    },
    async readVersion(cwd) {
        const r = await runBd(['version'], { cwd, maxMs: SMALL_COMMAND_MAX_MS });
        const m = r.code === 0 ? /(\d+\.\d+\.\d+)/.exec(r.stdout) : null;
        return m ? m[1] : null;
    },
    readTip(cwd) {
        return new Promise((resolve) => {
            execFile('git', ['rev-parse', '--verify', '-q', 'refs/dolt/data'], { cwd, windowsHide: true, timeout: SMALL_COMMAND_MAX_MS }, (err, out) => {
                const tip = err ? '' : String(out).trim();
                resolve(/^[0-9a-f]{1,64}$/.test(tip) ? tip : '');
            });
        });
    },
});

/**
 * @param {{
 *   dataDir: string,
 *   beadsView: { refresh: () => Promise<object>, snapshot: () => object },
 *   repoRoot: string|null,
 *   backlogMember?: { get: () => { member?: { name?: string }|null } },
 *   runners?: typeof realBacklogExportRunners,
 *   outbox?: ReturnType<typeof createCloudOutbox>,
 *   fs?: typeof fs,
 *   now?: () => number,
 *   setTimeout?: Function,
 *   clearTimeout?: Function,
 *   logger?: { log?: Function, warn?: Function },
 *   delayMs?: number, retryFirstMs?: number, retryMaxMs?: number,
 *   exportMaxMs?: number, pauseFirstMs?: number, pauseMaxMs?: number,
 * }} deps
 */
export function createBacklogExport(deps = {}) {
    if (!deps.dataDir) throw new TypeError('createBacklogExport requires a dataDir');
    if (!deps.beadsView || typeof deps.beadsView.refresh !== 'function') throw new TypeError('createBacklogExport requires a beadsView');
    const fsx = deps.fs ?? fs;
    const runners = deps.runners ?? realBacklogExportRunners;
    const view = deps.beadsView;
    const repoRoot = deps.repoRoot ?? null;
    const now = deps.now ?? Date.now;
    const setTimer = deps.setTimeout ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; });
    const clearTimer = deps.clearTimeout ?? clearTimeout;
    const logger = deps.logger ?? console;
    const log = (m) => (logger.log ?? (() => {}))(m);
    const warn = (m) => (logger.warn ?? logger.log ?? (() => {}))(m);
    const delayMs = deps.delayMs ?? DEFAULT_EXPORT_DELAY_MS;
    const retryFirstMs = deps.retryFirstMs ?? DEFAULT_RETRY_FIRST_MS;
    const retryMaxMs = deps.retryMaxMs ?? DEFAULT_RETRY_MAX_MS;
    const exportMaxMs = deps.exportMaxMs ?? EXPORT_MAX_MS;
    const pauseFirstMs = deps.pauseFirstMs ?? EXPORT_PAUSE_FIRST_MS;
    const pauseMaxMs = deps.pauseMaxMs ?? EXPORT_PAUSE_MAX_MS;
    const outbox = deps.outbox ?? createCloudOutbox({ dataDir: deps.dataDir, fs: fsx });
    const fileName = backlogExportName(repoRoot);

    let stopped = false;
    /** Bumped by every trigger; a round that started at an older value leaves the export owed. */
    let seq = 0;
    let writtenSeq = 0;
    let force = false;
    /** The sequence number at the last force request: a round that started
     *  before it never clears the request (a sprint end during a write). */
    let forceSeq = 0;
    /** The next round re-lists the clone (see refreshView). */
    let relist = false;
    /** Aborted by stop(): kills a running export's process tree. */
    const stopping = new AbortController();
    /** Sprints whose end was counted (bounded). */
    const endedSprints = new Set();
    /** Settles when the running `bd export` ends (null: none runs). */
    let exporting = null;
    let lastHash = null;
    let timer = null;
    let timerAt = null;
    let running = null;
    let retryMs = 0;
    let pauseMs = 0;
    let pausedUntil = 0;
    let bdVersion = null;
    /** The bd version in the last export written. */
    let writtenVersion = null;
    let prefix = null;
    let last = null;

    const switchOn = () => outbox.switchOn();
    const exportExists = () => outbox.exists(BACKLOG_EXPORT_KIND, fileName);
    const owed = () => seq !== writtenSeq;
    const removeExport = () => outbox.remove(BACKLOG_EXPORT_KIND, fileName);
    // At start: a write of an earlier run that never finished left its temporary file.
    try { outbox.removeTemps(BACKLOG_EXPORT_KIND); } catch { /* the first round tries again */ }

    function schedule(ms) {
        if (stopped) return;
        const at = now() + ms;
        if (timer !== null && timerAt <= at) return;
        if (timer !== null) clearTimer(timer);
        timerAt = at;
        timer = setTimer(() => { timer = null; timerAt = null; void run(); }, ms);
    }

    function retryLater(reason) {
        retryMs = retryMs ? Math.min(retryMs * 2, retryMaxMs) : retryFirstMs;
        warn(`[backlog-export] export owed, tried again in ${Math.round(retryMs / 1000)}s: ${reason}`);
        schedule(retryMs);
        return { written: false, reason };
    }

    async function refreshView(forceList) {
        // A check already running may predate the push that triggered this
        // round: wait for it, then check again.
        const joined = view.snapshot?.()?.refreshing === true;
        let snap = await view.refresh({ forceList: forceList && !joined });
        if (joined) snap = await view.refresh({ forceList });
        return snap;
    }

    async function writeExport(snap) {
        if (bdVersion === null) bdVersion = await runners.readVersion(repoRoot);
        if (prefix === null || force) prefix = (await runners.readPrefix(repoRoot)) ?? prefix;
        const remoteTip = await runners.readTip(repoRoot);
        const member = deps.backlogMember?.get?.()?.member?.name ?? null;
        const header = {
            _type: BACKLOG_EXPORT_HEADER_TYPE,
            schema: BACKLOG_EXPORT_SCHEMA,
            workFolder: repoRoot,
            member: typeof member === 'string' ? member : null,
            exportedAt: new Date(now()).toISOString(),
            checkedAt: isoOf(snap.asOf),
            remoteTip,
            bdVersion,
            issuePrefix: prefix,
        };
        return outbox.write(BACKLOG_EXPORT_KIND, fileName, async (tmp) => {
            let res;
            const ran = (async () => runners.runExport({ cwd: repoRoot, file: tmp, headerLine: JSON.stringify(header), maxMs: exportMaxMs, signal: stopping.signal }))();
            exporting = ran.then(() => {}, () => {});
            try {
                res = await ran;
            } catch (err) {
                res = { code: null, stderr: String(err && err.message ? err.message : err), timedOut: false };
            } finally {
                exporting = null;
            }
            if (stopped) return { ok: false, error: 'the supervisor stopped' };
            if (res.timedOut) return { ok: false, timedOut: true };
            if (res.code !== 0) return { ok: false, error: `bd export exited ${res.code}: ${String(res.stderr || '').trim().slice(0, 300) || '(no output)'}` };
            return { ok: true, header };
        });
    }

    async function round() {
        const startSeq = seq;
        const startedAt = now();
        if (!switchOn()) {
            writtenSeq = seq;
            force = false;
            if (exportExists()) removeExport();
            return { written: false, reason: 'off' };
        }
        // Rounds run one at a time, so a temporary file here is a leftover.
        outbox.removeTemps(BACKLOG_EXPORT_KIND);
        if (!exportExists()) { force = true; forceSeq = Math.max(forceSeq, startSeq); }
        if (!owed() && !force) return { written: false, reason: 'nothing owed' };
        if (now() < pausedUntil) { schedule(pausedUntil - now()); return { written: false, reason: 'paused after a slow export' }; }
        // The view lists again only when the remote tip moved: a round the fleet
        // server asks for, or a sprint end, re-lists, so edits made in the clone
        // and not yet pushed are exported too.
        const wantList = relist;
        relist = false;
        const snap = await refreshView(wantList);
        if (snap.lastSkip && snap.lastSkip.at >= startedAt) { relist = relist || wantList; return retryLater(`the beads view skipped its refresh (${snap.lastSkip.reason})`); }
        if (snap.lastError && snap.lastError.at >= startedAt) { relist = relist || wantList; return retryLater(`the beads view could not refresh (${snap.lastError.message})`); }
        if (!Array.isArray(snap.rows)) return retryLater('the beads view has no rows yet');
        const hash = crypto.createHash('sha256').update(JSON.stringify(snap.rows)).digest('hex');
        // bd may have been changed (an upgrade to the pinned version): a round
        // the fleet server asks for, or a sprint end, reads it again, and a new
        // version rewrites the export although the backlog did not change.
        if (wantList || bdVersion === null) {
            const v = await runners.readVersion(repoRoot);
            if (v) bdVersion = v;
        }
        const versionChanged = writtenVersion !== null && bdVersion !== null && bdVersion !== writtenVersion;
        if (!force && !versionChanged && hash === lastHash) {
            writtenSeq = startSeq;
            retryMs = 0;
            if (owed()) schedule(delayMs);
            // The file still holds this backlog: say when the view last
            // confirmed it, so a reader does not take the export time for it.
            return { written: false, reason: 'unchanged', workFolder: repoRoot, checkedAt: isoOf(snap.asOf) };
        }
        if (!switchOn()) return { written: false, reason: 'off' };
        const out = await writeExport(snap);
        if (out.ok) {
            writtenVersion = out.header.bdVersion;
            lastHash = hash;
            writtenSeq = startSeq;
            if (forceSeq <= startSeq) force = false;
            retryMs = 0;
            pauseMs = 0;
            last = { exportedAt: out.header.exportedAt, rows: snap.rows.length };
            log(`[backlog-export] wrote the backlog export (${snap.rows.length} issues listed)`);
            if (owed()) schedule(delayMs);
            return { written: true, exportedAt: out.header.exportedAt, workFolder: repoRoot, checkedAt: out.header.checkedAt };
        }
        if (out.off) { writtenSeq = seq; force = false; return { written: false, reason: 'off' }; }
        if (out.timedOut) {
            pauseMs = pauseMs ? Math.min(pauseMs * 2, pauseMaxMs) : pauseFirstMs;
            pausedUntil = now() + pauseMs;
            warn(`[backlog-export] bd export did not finish within ${Math.round(exportMaxMs / 1000)}s and was stopped; the export stays owed and is tried again in ${Math.round(pauseMs / 60_000)} minutes`);
            schedule(pauseMs);
            return { written: false, reason: 'export too slow' };
        }
        return retryLater(out.error);
    }

    function run() {
        if (stopped) return Promise.resolve({ written: false, reason: 'stopped' });
        if (running) {
            // A trigger during a round: one more round after it.
            return running.then(() => run());
        }
        running = round()
            .catch((err) => retryLater(`unexpected failure: ${err && err.message ? err.message : err}`))
            .finally(() => { running = null; });
        return running;
    }

    return {
        name: 'backlog-export',
        /** A sprint released the dolt push mutex. Nothing at all without the switch. */
        kick() {
            if (stopped || !switchOn()) return false;
            seq += 1;
            schedule(delayMs);
            return true;
        },
        /**
         * A sprint ended: one more export, even when nothing changed. Several
         * paths see the same end (the child's exit, the watchdog): with
         * `sprintId`, an end already counted is not counted again.
         */
        sprintEnded(sprintId) {
            if (stopped || !switchOn()) return false;
            if (typeof sprintId === 'string' && sprintId) {
                if (endedSprints.has(sprintId)) return false;
                endedSprints.add(sprintId);
                if (endedSprints.size > 500) endedSprints.delete(endedSprints.values().next().value);
            }
            seq += 1;
            force = true;
            forceSeq = seq;
            relist = true;
            schedule(delayMs);
            return true;
        },
        /** The fleet server's check: a round now; resolves when it is done. */
        async refreshNow() {
            if (stopped) return { written: false, reason: 'stopped' };
            if (!switchOn()) return round();
            seq += 1;
            relist = true;
            if (timer !== null) { clearTimer(timer); timer = null; timerAt = null; }
            return run();
        },
        status() {
            let viewCheckedAt = null;
            try { viewCheckedAt = isoOf(view.snapshot().asOf); } catch { /* no view */ }
            return { switchOn: switchOn(), owed: owed(), force, running: running !== null, pausedUntil: pausedUntil || null, last, viewCheckedAt };
        },
        /**
         * Resolves when no `bd export` runs (at most its 60 s limit): a sprint
         * launch check waits for it before its own time limit starts.
         */
        exportIdle() {
            if (!exporting) return Promise.resolve();
            // Never longer than the export's limit plus the kill give-up and a margin.
            return Promise.race([exporting, new Promise((r) => { const t = setTimeout(r, exportMaxMs + (deps.killGiveUpMs ?? KILL_GIVE_UP_MS) + (deps.idleMarginMs ?? 5_000)); t.unref?.(); })]);
        },
        /** The clone this supervisor exports (every refresh answer names it). */
        workFolder: repoRoot,
        /** Resolves when no round runs (tests). */
        async idle() { while (running) await running; },
        /**
         * Stops the rounds; a running export is killed (process tree) and its
         * temporary file removed. Resolves when the round has ended.
         */
        async stop() {
            stopped = true;
            if (timer !== null) clearTimer(timer);
            timer = null;
            stopping.abort();
            if (running) await running.catch(() => {});
        },
    };
}

/**
 * POST /api/cloud-backlog-export/refresh (the fleet server of this computer
 * only): one export round now; answers when it is done.
 */
function isoOf(ms) {
    return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function registerBacklogExportRoutes(supervisor, backlogExport, http) {
    const { sendJson } = http;
    supervisor.route('POST', '/api/cloud-backlog-export/refresh', async (req, res) => {
        let out;
        try {
            out = await backlogExport.refreshNow();
        } catch (err) {
            out = { written: false, reason: String(err && err.message ? err.message : err) };
        }
        // Every answer names the clone, so a busy or paused round is told apart
        // from a supervisor that works in another clone.
        sendJson(res, 200, { workFolder: backlogExport.workFolder ?? null, ...out, status: backlogExport.status() });
    });
    // Read only: whether an export is owed, forced, running or paused.
    supervisor.route('GET', '/api/cloud-backlog-export/status', async (req, res) => {
        sendJson(res, 200, backlogExport.status());
    });
}
