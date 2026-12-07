// =============================================================================
// Beads database size probe -- warn (never act) when a project's beads Dolt
// store grows past a threshold, and point a person at the maintenance
// playbook (docs/beads-maintenance-playbook.md, shipped next to this package).
//
// Shared by the supervisor (bin/serve.mjs: startup + periodic check, health
// field, dashboard banner, launch warnings, run-log preamble) and the /pm
// skill (bin/beads-size.mjs, a small CLI around probeBeadsSize()).
//
// Two measurements:
//   - LOCAL (cheap, every check): the on-disk size of the project's Dolt store
//     under .beads -- `embeddeddolt/` (embedded mode) or `dolt/` (server mode),
//     chosen from .beads/metadata.json. Sibling folders such as `backup/` and
//     `tmp/` are NOT part of the store (the playbook does not shrink them), so
//     they are reported separately as the .beads total, never thresholded.
//   - REMOTE (only when the local store is over the warning threshold, and
//     bounded by a timeout): the git-backed Dolt remote's refs/dolt/data tree.
//     A throwaway bare repo under the OS temp dir fetches that one ref at depth
//     1 and `git ls-tree -r -l` sums its blob sizes; the temp repo is removed
//     afterwards. A non-git remote, an unset remote, a timeout or a fetch
//     failure is reported in `errors`, never silently skipped.
//
// No `bd` command runs here: anything that opens the Dolt engine would contend
// with the supervisor's own pulls for the store lock. And no code path here
// (or anywhere in this feature) runs the destructive maintenance itself --
// that is a person's call, between sprints, after notifying everyone.
//
// Thresholds: env var > project config (.beads/config.local.yaml, then
// .beads/config.yaml, flat keys `beads-size.warn-mb` / `beads-size.critical-mb`)
// > default (100 MB warning, 300 MB critical).
// =============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn as nodeSpawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defaultDataDir } from './ledger.mjs';
import { discoverBeadsDir } from './beads-identity.mjs';

export const MB = 1024 * 1024;
export const DEFAULT_WARN_MB = 100;
export const DEFAULT_CRITICAL_MB = 300;
export const DEFAULT_REMOTE_TIMEOUT_MS = 120_000;
export const DEFAULT_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
export const DEFAULT_REMOTE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export const ENV_WARN_MB = 'FLEET_BEADS_SIZE_WARN_MB';
export const ENV_CRITICAL_MB = 'FLEET_BEADS_SIZE_CRITICAL_MB';
export const ENV_REMOTE_TIMEOUT_MS = 'FLEET_BEADS_SIZE_REMOTE_TIMEOUT_MS';
export const ENV_CHECK_INTERVAL_MS = 'FLEET_BEADS_SIZE_INTERVAL_MS';
export const ENV_REMOTE_INTERVAL_MS = 'FLEET_BEADS_SIZE_REMOTE_INTERVAL_MS';
export const REMOTE_CACHE_FILE = 'beads-size-remote.json';

export const CONFIG_KEY_WARN_MB = 'beads-size.warn-mb';
export const CONFIG_KEY_CRITICAL_MB = 'beads-size.critical-mb';
const CONFIG_FILES = ['config.local.yaml', 'config.yaml'];

export const DOLT_DATA_REF = 'refs/dolt/data';
export const PLAYBOOK_FILE_NAME = 'beads-maintenance-playbook.md';

/**
 * Absolute path of the maintenance playbook as this install ships it: the
 * package's own docs/ folder, a sibling of src/ in the repo and in the
 * installed workflow tree alike.
 * @param {{ moduleUrl?: string, exists?: (p: string) => boolean }} [opts]
 * @returns {{ path: string, exists: boolean }}
 */
export function resolvePlaybookPath(opts = {}) {
    const here = path.dirname(fileURLToPath(opts.moduleUrl ?? import.meta.url));
    const p = path.resolve(here, '..', '..', 'docs', PLAYBOOK_FILE_NAME);
    const exists = (opts.exists ?? fs.existsSync)(p);
    return { path: p, exists: !!exists };
}

function positiveNumber(v) {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(String(v).trim().replace(/^["']|["']$/g, ''));
    return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Reads one flat `key: value` line from a bd YAML config file. bd writes its
 * own dotted keys flat (`sync.remote: "..."`), so no YAML parser is needed.
 * @returns {string|null}
 */
export function readFlatYamlKey(text, key) {
    if (typeof text !== 'string') return null;
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^\\s*${escaped}\\s*:\\s*(.*?)\\s*(?:#.*)?$`, 'm');
    const m = re.exec(text);
    if (!m) return null;
    return m[1].replace(/^["']|["']$/g, '');
}

function readBeadsConfigKey(beadsDir, key, fsImpl) {
    if (!beadsDir) return null;
    for (const name of CONFIG_FILES) {
        let text;
        try {
            text = fsImpl.readFileSync(path.join(beadsDir, name), 'utf8');
        } catch {
            continue;
        }
        const v = readFlatYamlKey(text, key);
        if (v !== null && v !== '') return { value: v, source: `${name} ${key}` };
    }
    return null;
}

/**
 * Resolve the warning/critical thresholds and the remote-measurement timeout.
 * Precedence per value: env var, then the project's .beads config, then the
 * default. A critical level at or below the warning level is lifted to the
 * warning level (the message then just says CRITICAL at that size).
 * @param {{ beadsDir?: string|null, env?: object, fs?: object }} [opts]
 */
export function resolveBeadsSizeConfig(opts = {}) {
    const env = opts.env ?? process.env;
    const fsImpl = opts.fs ?? fs;
    const pick = (envName, cfgKey, dflt) => {
        const fromEnv = positiveNumber(env[envName]);
        if (fromEnv !== null) return { value: fromEnv, source: `env ${envName}` };
        const cfg = readBeadsConfigKey(opts.beadsDir, cfgKey, fsImpl);
        const fromCfg = cfg ? positiveNumber(cfg.value) : null;
        if (fromCfg !== null) return { value: fromCfg, source: cfg.source };
        return { value: dflt, source: 'default' };
    };
    const warn = pick(ENV_WARN_MB, CONFIG_KEY_WARN_MB, DEFAULT_WARN_MB);
    const crit = pick(ENV_CRITICAL_MB, CONFIG_KEY_CRITICAL_MB, DEFAULT_CRITICAL_MB);
    const timeout = positiveNumber(env[ENV_REMOTE_TIMEOUT_MS]);
    // 0 is meaningful here: never measure the remote.
    const rawRemoteInterval = env[ENV_REMOTE_INTERVAL_MS];
    const remoteInterval = rawRemoteInterval !== undefined && String(rawRemoteInterval).trim() === '0'
        ? 0
        : positiveNumber(rawRemoteInterval);
    return {
        remoteIntervalMs: remoteInterval ?? DEFAULT_REMOTE_INTERVAL_MS,
        warnBytes: Math.round(warn.value * MB),
        criticalBytes: Math.round(Math.max(crit.value, warn.value) * MB),
        warnSource: warn.source,
        criticalSource: crit.source,
        remoteTimeoutMs: timeout ?? DEFAULT_REMOTE_TIMEOUT_MS,
    };
}

/** Largest delay setInterval honours; above it Node fires every 1 ms. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** Periodic check interval (supervisor): env override, else 4 hours; clamped to the timer max. */
export function resolveBeadsSizeIntervalMs(env = process.env) {
    return Math.min(positiveNumber(env[ENV_CHECK_INTERVAL_MS]) ?? DEFAULT_CHECK_INTERVAL_MS, MAX_TIMER_MS);
}

/**
 * bd's `.beads/redirect`: the first non-blank, non-# line names the real
 * beads directory, relative to the project root (the parent of .beads) unless
 * absolute. Followed once, like bd; an unusable target keeps `beadsDir`.
 */
export function followBeadsRedirect(beadsDir, fsImpl = fs) {
    if (!beadsDir) return beadsDir;
    let text;
    try {
        text = fsImpl.readFileSync(path.join(beadsDir, 'redirect'), 'utf8');
    } catch {
        return beadsDir;
    }
    const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
    if (!line) return beadsDir;
    const target = path.isAbsolute(line) ? line : path.resolve(path.dirname(beadsDir), line);
    try {
        return fsImpl.statSync(target).isDirectory() ? target : beadsDir;
    } catch {
        return beadsDir;
    }
}

/** The error a probe step throws once its AbortSignal fires. */
export function probeAbortedError() {
    const err = new Error('beads size check stopped');
    err.name = 'AbortError';
    return err;
}

/**
 * Sum of regular-file sizes under `dir` (lstat, symlinks not followed). A
 * file that vanishes or is locked mid-walk is skipped and counted in
 * `skipped`; an unreadable root throws. An aborted `signal` stops the walk
 * before the next readdir/lstat (AbortError); no handle stays open between
 * steps, so once this settles nothing under `dir` is held.
 * @param {string} dir
 * @param {object} [fsImpl]
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ bytes: number, files: number, skipped: number }>}
 */
export async function measureDirBytes(dir, fsImpl = fs, signal) {
    const fsp = fsImpl.promises;
    let bytes = 0, files = 0, skipped = 0;
    const check = () => { if (signal && signal.aborted) throw probeAbortedError(); };
    const walk = async (d, isRoot) => {
        check();
        let entries;
        try {
            entries = await fsp.readdir(d, { withFileTypes: true });
        } catch (err) {
            if (isRoot) throw err;
            skipped++;
            return;
        }
        for (const e of entries) {
            const p = path.join(d, e.name);
            if (e.isSymbolicLink()) continue;
            if (e.isDirectory()) { await walk(p, false); continue; }
            check();
            try {
                const st = await fsp.lstat(p);
                if (st.isFile()) { bytes += st.size; files++; }
            } catch {
                skipped++;
            }
        }
    };
    await walk(dir, true);
    return { bytes, files, skipped };
}

/**
 * Which folder under .beads holds the Dolt store: metadata.json's dolt_mode
 * picks `embeddeddolt` (embedded) or `dolt` (server); otherwise whichever of
 * the two exists.
 * @returns {string|null} absolute store dir, or null when none exists
 */
export function resolveDoltStoreDir(beadsDir, fsImpl = fs) {
    const candidates = [];
    try {
        const meta = JSON.parse(fsImpl.readFileSync(path.join(beadsDir, 'metadata.json'), 'utf8'));
        if (meta && meta.dolt_mode === 'embedded') candidates.push('embeddeddolt');
        else if (meta && meta.dolt_mode) candidates.push('dolt');
    } catch { /* no/invalid metadata.json: fall back to probing both */ }
    for (const c of ['embeddeddolt', 'dolt']) if (!candidates.includes(c)) candidates.push(c);
    for (const c of candidates) {
        const p = path.join(beadsDir, c);
        try {
            if (fsImpl.statSync(p).isDirectory()) return p;
        } catch { /* try next */ }
    }
    return null;
}

/**
 * The git URL to fetch for a bd `sync.remote` value, or why it cannot be
 * measured. bd's git-backed Dolt remotes are written `git+<url>`; any other
 * scheme (a Dolt remote API, cloud storage, file://) is not a git remote.
 * @returns {{ url: string }|{ reason: string }}
 */
export function gitUrlFromSyncRemote(syncRemote) {
    const v = typeof syncRemote === 'string' ? syncRemote.trim() : '';
    if (!v) return { reason: 'no sync.remote is configured (local-only beads database)' };
    if (/^git\+/i.test(v)) return { url: v.slice(4) };
    return { reason: `sync.remote '${redactUrl(v)}' is not a git-backed remote, so its size is not measured` };
}

/**
 * Mask every user:password@ in a URL -- or in any text that embeds URLs, such
 * as git's stderr -- before it is shown, logged or cached anywhere.
 */
export function redactUrl(u) {
    // Greedy up to the LAST '@' before the host, so a password containing '@'
    // (https://u:p@ss@h) is masked whole.
    return String(u ?? '').replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s'"]*@/gi, '$1***@');
}

/** Read sync.remote straight from the .beads config files (no bd). */
export function readSyncRemoteFromConfig(beadsDir, fsImpl = fs) {
    const hit = readBeadsConfigKey(beadsDir, 'sync.remote', fsImpl);
    return hit ? hit.value : '';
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

/**
 * Run git with a hard deadline that kills the whole process tree (git fetch
 * spawns a transport helper). Never prompts for credentials.
 * @returns {Promise<{ code: number|null, stdout: string, stderr: string, timedOut: boolean }>}
 */
/**
 * The env every probe git runs with: no prompt of any kind (terminal, GCM,
 * askpass helpers), and no inherited GIT_DIR/GIT_WORK_TREE that could point
 * the init/fetch at some other repository.
 */
export function probeGitEnv(env = process.env) {
    const out = { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' };
    for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY']) delete out[k];
    return out;
}

/** git's leading `-c` options for every probe step. */
export const PROBE_GIT_CONFIG = Object.freeze(['-c', 'credential.interactive=never']);
/** Added only when the user has no ssh command of their own (see userSshCommandSet). */
export const PROBE_SSH_BATCH_CONFIG = Object.freeze(['-c', 'core.sshCommand=ssh -o BatchMode=yes']);

/**
 * Does the user already choose how git runs ssh -- GIT_SSH_COMMAND / GIT_SSH
 * in the env, or core.sshCommand configured for the project repo (local or
 * global)? Then the probe leaves it alone and relies on its deadline plus
 * GIT_TERMINAL_PROMPT=0 instead of forcing BatchMode.
 * @returns {Promise<boolean>}
 */
export async function userSshCommandSet({ env = process.env, projectDir, runGit = runGitBounded, signal } = {}) {
    if ((env.GIT_SSH_COMMAND && String(env.GIT_SSH_COMMAND).trim()) || (env.GIT_SSH && String(env.GIT_SSH).trim())) return true;
    const args = projectDir ? ['-C', projectDir, 'config', '--get', 'core.sshCommand'] : ['config', '--global', '--get', 'core.sshCommand'];
    const r = await runGit(args, { cwd: projectDir || os.tmpdir(), timeoutMs: 10_000, env, config: [], signal });
    return r.code === 0 && String(r.stdout || '').trim() !== '';
}

export function runGitBounded(args, { cwd, timeoutMs, spawn = nodeSpawn, env = process.env, killWaitMs = 5000, config = PROBE_GIT_CONFIG, signal } = {}) {
    return new Promise((resolve) => {
        if (signal && signal.aborted) {
            resolve({ code: null, stdout: '', stderr: 'beads size check stopped', timedOut: false, aborted: true });
            return;
        }
        let child;
        try {
            child = spawn('git', [...config, ...args], {
                cwd,
                windowsHide: true,
                detached: process.platform !== 'win32',
                stdio: ['ignore', 'pipe', 'pipe'],
                env: probeGitEnv(env),
            });
        } catch (err) {
            resolve({ code: null, stdout: '', stderr: err && err.message ? err.message : String(err), timedOut: false });
            return;
        }
        let stdout = '', stderr = '', timedOut = false, aborted = false, killed = false, done = false;
        const onAbort = () => { aborted = true; kill(); };
        const finish = (code) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve({ code, stdout, stderr, timedOut, ...(aborted ? { aborted: true } : {}) });
        };
        // On the deadline or an abort: kill the tree, then wait (bounded) for
        // git to exit, so neither the temp repo removal nor the supervisor's
        // exit happens under a live git process.
        function kill() {
            if (killed || done) return;
            killed = true;
            killTree(child);
            const giveUp = setTimeout(() => finish(null), killWaitMs);
            if (typeof giveUp.unref === 'function') giveUp.unref();
        }
        const timer = setTimeout(() => { timedOut = true; kill(); }, Math.max(1, timeoutMs));
        if (typeof timer.unref === 'function') timer.unref();
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        child.stdout?.on('data', (d) => { stdout += d; });
        child.stderr?.on('data', (d) => { stderr += d; });
        child.on('error', (err) => { stderr += err && err.message ? err.message : String(err); finish(null); });
        child.on('close', (code) => finish(code));
    });
}

/** Sum the size column of `git ls-tree -r -l` output (blobs only). */
export function sumLsTreeSizes(text) {
    let bytes = 0, blobs = 0;
    for (const line of String(text ?? '').split(/\r?\n/)) {
        const m = /^\d+\s+blob\s+[0-9a-f]+\s+(\d+)\t/.exec(line);
        if (m) { bytes += Number(m[1]); blobs++; }
    }
    return { bytes, blobs };
}

/**
 * Measure the remote refs/dolt/data tree: fetch it (depth 1) into a temp bare
 * repo and sum `ls-tree -r -l`. `timeoutMs` is ONE overall deadline for all
 * three git steps together. The temp repo is always removed; a failed removal
 * is reported (`cleanupError`) rather than swallowed. Stale `beads-size-*`
 * temp dirs (a supervisor killed mid-fetch) older than a day are swept first.
 * @returns {Promise<({ bytes: number }|{ error: string }) & { cleanupError?: string }>}
 */
export const TEMP_PREFIX = 'beads-size-';
export const STALE_TEMP_MS = 24 * 60 * 60 * 1000;

export function sweepStaleTempDirs({ tmpRoot = os.tmpdir(), fsImpl = fs, now = Date.now } = {}) {
    let names = [];
    try { names = fsImpl.readdirSync(tmpRoot); } catch { return; }
    for (const n of names) {
        if (!n.startsWith(TEMP_PREFIX)) continue;
        const p = path.join(tmpRoot, n);
        try {
            const st = fsImpl.statSync(p);
            if (st.isDirectory() && now() - st.mtimeMs > STALE_TEMP_MS) fsImpl.rmSync(p, { recursive: true, force: true, maxRetries: 3 });
        } catch { /* in use or already gone; next sweep */ }
    }
}

export async function measureRemoteDoltData({ url, timeoutMs = DEFAULT_REMOTE_TIMEOUT_MS, runGit = runGitBounded, tmpRoot = os.tmpdir(), fsImpl = fs, now = Date.now, projectDir, env = process.env, sshCommandSet = userSshCommandSet, signal } = {}) {
    const stopped = { error: 'beads size check stopped', aborted: true };
    if (signal && signal.aborted) return { ...stopped };
    sweepStaleTempDirs({ tmpRoot, fsImpl, now });
    // Respect a user's own ssh setup; otherwise make ssh non-interactive too.
    let ownSsh = false;
    try { ownSsh = await sshCommandSet({ env, projectDir, signal }); } catch { ownSsh = false; }
    if (signal && signal.aborted) return { ...stopped };
    const config = ownSsh ? [...PROBE_GIT_CONFIG] : [...PROBE_SSH_BATCH_CONFIG, ...PROBE_GIT_CONFIG];
    const baseRunGit = runGit;
    runGit = (a, o) => baseRunGit(a, { ...o, config, env, signal });
    let dir;
    try {
        dir = fsImpl.mkdtempSync(path.join(tmpRoot, TEMP_PREFIX));
    } catch (err) {
        return { error: `could not create a temp dir for the remote measurement: ${err && err.message ? err.message : err}` };
    }
    const shown = redactUrl(url);
    const deadline = now() + timeoutMs;
    const remaining = () => Math.max(1, deadline - now());
    const fail = (step, r) => {
        if (r.aborted) return { error: `measuring ${DOLT_DATA_REF} on ${shown} was stopped (${step})`, aborted: true };
        if (r.timedOut) return { error: `measuring ${DOLT_DATA_REF} on ${shown} timed out after ${Math.round(timeoutMs / 1000)}s total (${step})` };
        const detail = (r.stderr || '').trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' / ') || `exit ${r.code}`;
        return { error: `measuring ${DOLT_DATA_REF} on ${shown} failed at '${step}': ${redactUrl(detail)}` };
    };
    let out;
    try {
        let r = await runGit(['init', '--bare', '-q', dir], { cwd: tmpRoot, timeoutMs: remaining() });
        if (r.code !== 0) { out = fail('git init', r); return out; }
        r = await runGit([`--git-dir=${dir}`, 'fetch', '--depth=1', '--no-tags', '-q', url, `+${DOLT_DATA_REF}:${DOLT_DATA_REF}`], { cwd: dir, timeoutMs: remaining() });
        if (r.code !== 0) { out = fail('git fetch', r); return out; }
        r = await runGit([`--git-dir=${dir}`, 'ls-tree', '-r', '-l', DOLT_DATA_REF], { cwd: dir, timeoutMs: remaining() });
        if (r.code !== 0) { out = fail('git ls-tree', r); return out; }
        out = { bytes: sumLsTreeSizes(r.stdout).bytes };
        return out;
    } finally {
        try {
            fsImpl.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
        } catch (err) {
            if (out) out.cleanupError = `could not remove the temp repo ${dir}: ${err && err.message ? err.message : err}`;
        }
    }
}

/**
 * The last remote measurement per remote URL, on disk in the supervisor data
 * dir, so the supervisor and the CLI on one host share it and the (large)
 * refs/dolt/data download happens at most once per remote interval.
 * Entry: { bytes?: number, error?: string, measuredAt: number (epoch ms) }.
 * Read/write failures are swallowed: a missing cache only means a re-measure.
 */
export function createFileRemoteCache({ filePath = path.join(defaultDataDir(), REMOTE_CACHE_FILE), fs: fsImpl = fs } = {}) {
    const load = () => {
        try {
            const j = JSON.parse(fsImpl.readFileSync(filePath, 'utf8'));
            return j && typeof j === 'object' ? j : {};
        } catch {
            return {};
        }
    };
    return {
        filePath,
        read(url) {
            const e = load()[url];
            return e && typeof e.measuredAt === 'number' ? e : null;
        },
        write(url, entry) {
            try {
                const all = load();
                all[url] = entry;
                fsImpl.mkdirSync(path.dirname(filePath), { recursive: true });
                const tmp = `${filePath}.${process.pid}.tmp`;
                fsImpl.writeFileSync(tmp, JSON.stringify(all, null, 2));
                fsImpl.renameSync(tmp, filePath);
                return null;
            } catch (err) {
                // The result itself is still reported; the caller surfaces this
                // so a cache that never persists (= a download every check) is visible.
                return `could not write the remote size cache ${filePath}: ${err && err.message ? err.message : err}`;
            }
        },
    };
}

/** "3h" / "25m" / "2d" / "just now" -- how long ago `atMs` was. */
export function formatAge(ageMs) {
    const m = Math.floor(Math.max(0, ageMs) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    if (h < 48) return `${h}h ago`;
    return `${Math.floor(h / 24)}d ago`;
}

/** "412.3 MB" -- one decimal, MiB. */
export function formatMb(bytes) {
    return `${(bytes / MB).toFixed(1)} MB`;
}

function levelFor(bytes, cfg) {
    if (bytes == null) return 'ok';
    if (bytes >= cfg.criticalBytes) return 'critical';
    if (bytes >= cfg.warnBytes) return 'warning';
    return 'ok';
}
const RANK = { ok: 0, warning: 1, critical: 2 };

/**
 * The one operator-facing sentence set every surface shows (log line, health,
 * dashboard, launch warning, run log, /pm). Names the size(s), the threshold,
 * the playbook path, and that a person runs it between sprints after
 * notifying everyone. Returns null when there is nothing to say.
 */
export function formatBeadsSizeMessage(r) {
    if (!r || !r.level || r.level === 'ok') return null;
    const thr = `warning threshold ${formatMb(r.warnBytes)}, critical ${formatMb(r.criticalBytes)}`;
    const sizes = [];
    if (r.local && typeof r.local.bytes === 'number') {
        sizes.push(`local Dolt store ${formatMb(r.local.bytes)} (${r.local.dir})`);
    } else {
        sizes.push('local Dolt store size unknown');
    }
    if (r.remote && typeof r.remote.bytes === 'number') {
        sizes.push(`remote ${DOLT_DATA_REF} ${formatMb(r.remote.bytes)} (${r.remote.url}, measured ${formatAge(r.remote.ageMs ?? 0)})`);
    }
    const head = r.level === 'critical'
        ? `beads database is CRITICALLY large: ${sizes.join(', ')} -- ${thr}. Schedule maintenance before the next sprint.`
        : r.level === 'warning'
            ? `beads database is large: ${sizes.join(', ')} -- ${thr}.`
            : `beads database size check failed: ${sizes.join(', ')} -- ${thr}.`;
    const problems = r.errors && r.errors.length ? ` Probe problems: ${r.errors.join('; ')}.` : '';
    const book = r.playbook && r.playbook.exists
        ? `the beads maintenance playbook at ${r.playbook.path}`
        : `the beads maintenance playbook (not found at ${r.playbook ? r.playbook.path : '(unknown)'} -- this install did not ship it)`;
    const lead = r.level === 'error' ? 'If it is over the threshold, shrink it with' : 'To shrink it, follow';
    return `${head}${problems} ${lead} ${book}. It is destructive (it rewrites the beads history every clone shares): ` +
        'a person must run it between sprints, after notifying everyone who uses this beads database. Nothing runs it automatically.';
}

/**
 * One full size check. Never throws: every failure lands in `errors` and,
 * when the local size itself is unknown, `level` is 'error'.
 * @param {{
 *   beadsDir: string|null,
 *   syncRemote?: string,            // bd's sync.remote; read from config when omitted
 *   env?: object,
 *   fs?: object,
 *   measureRemote?: typeof measureRemoteDoltData,
 *   remoteCache?: { read(url: string): object|null, write(url: string, entry: object): void }|null,
 *                                   // default: the shared file cache; null disables caching
 *   skipRemote?: boolean,           // local only (a sprint CLI launch): no remote fetch, no remote note
 *   playbook?: { path: string, exists: boolean },
 *   now?: () => number,
 *   signal?: AbortSignal,           // stops the walk and kills any git child; the result then has aborted: true
 * }} opts
 */
export async function probeBeadsSize(opts = {}) {
    const fsImpl = opts.fs ?? fs;
    const beadsDir = opts.beadsDir ? followBeadsRedirect(path.resolve(opts.beadsDir), fsImpl) : null;
    const cfg = resolveBeadsSizeConfig({ beadsDir, env: opts.env, fs: fsImpl });
    const now = opts.now ?? Date.now;
    const errors = [];
    const result = {
        level: 'ok',
        checkedAt: new Date(now()).toISOString(),
        beadsDir,
        local: null,
        beadsTotalBytes: null,
        remote: null,
        warnBytes: cfg.warnBytes,
        criticalBytes: cfg.criticalBytes,
        thresholdSource: cfg.warnSource,
        playbook: opts.playbook ?? resolvePlaybookPath(),
        errors,
        message: null,
    };
    if (!beadsDir) {
        errors.push('no .beads directory was found, so the beads database size cannot be measured');
    } else {
        const store = resolveDoltStoreDir(beadsDir, fsImpl);
        if (!store) {
            errors.push(`no Dolt store (embeddeddolt/ or dolt/) found under ${beadsDir}`);
        } else {
            try {
                const m = await measureDirBytes(store, fsImpl, opts.signal);
                result.local = { dir: store, bytes: m.bytes };
                if (m.skipped) errors.push(`${m.skipped} entr${m.skipped === 1 ? 'y' : 'ies'} under ${store} could not be read and were not counted`);
            } catch (err) {
                errors.push(`measuring ${store} failed: ${err && err.message ? err.message : err}`);
            }
        }
        try {
            result.beadsTotalBytes = (await measureDirBytes(beadsDir, fsImpl, opts.signal)).bytes;
        } catch { /* informational only; the store measurement above is what counts */ }
    }

    let level = result.local ? levelFor(result.local.bytes, cfg) : 'error';
    const aborted = () => !!(opts.signal && opts.signal.aborted);
    if (result.local && level !== 'ok' && !opts.skipRemote && cfg.remoteIntervalMs > 0 && !aborted()) {
        // Only now pay for the remote measurement (bounded, off the hot path),
        // and at most once per remote interval: a fresh cached result (from
        // this process or another on the same host) is reused with its age.
        // An empty/blank value means the caller's own read of sync.remote failed
        // (the supervisor's startup identity probe stores '' then): fall back to
        // the .beads config file, as when it is omitted.
        const givenRemote = typeof opts.syncRemote === 'string' ? opts.syncRemote.trim() : opts.syncRemote;
        const syncRemote = givenRemote !== undefined && givenRemote !== '' ? opts.syncRemote : readSyncRemoteFromConfig(beadsDir, fsImpl);
        const target = gitUrlFromSyncRemote(syncRemote);
        if ('reason' in target) {
            errors.push(`remote size not measured: ${target.reason}`);
        } else {
            const key = redactUrl(target.url);
            const cache = opts.remoteCache === undefined ? createFileRemoteCache({ fs: fsImpl }) : opts.remoteCache;
            const t = now();
            let entry = cache ? cache.read(key) : null;
            if (!entry || !(entry.measuredAt <= t && t - entry.measuredAt < cfg.remoteIntervalMs)) {
                const measure = opts.measureRemote ?? measureRemoteDoltData;
                const rm = await measure({ url: target.url, timeoutMs: cfg.remoteTimeoutMs, projectDir: path.dirname(beadsDir), signal: opts.signal });
                entry = rm && typeof rm.bytes === 'number'
                    ? { bytes: rm.bytes, measuredAt: t }
                    : { error: redactUrl((rm && rm.error) || 'unknown error'), measuredAt: t };
                if (rm && rm.cleanupError) errors.push(rm.cleanupError);
                // A stopped measurement says nothing about the remote: never cache it.
                const writeError = cache && !(rm && rm.aborted) ? cache.write(key, entry) : null;
                if (writeError) errors.push(writeError);
            }
            const ageMs = Math.max(0, t - entry.measuredAt);
            if (typeof entry.bytes === 'number') {
                result.remote = { url: key, bytes: entry.bytes, measuredAt: new Date(entry.measuredAt).toISOString(), ageMs };
                const rl = levelFor(entry.bytes, cfg);
                if (RANK[rl] > RANK[level]) level = rl;
            } else {
                errors.push(`remote size not measured (${formatAge(ageMs)}): ${entry.error}`);
            }
        }
    }
    result.level = level;
    if (aborted()) result.aborted = true;
    // No local .beads at all is a supported mode (the beads live on the
    // members); health still says level 'error' with the reason, but there is
    // no message, so no log line, banner, launch warning or run-log line.
    result.message = beadsDir ? formatBeadsSizeMessage(result) : null;
    return result;
}

/**
 * Set by the supervisor's spawner on a sprint child whose run log it already
 * started with the size warning, so the child does not repeat it.
 */
export const ENV_SIZE_REPORTED = 'FLEET_SPRINT_BEADS_SIZE_REPORTED';

/**
 * The one line a sprint CLI launch prints at the top of its run log when the
 * local beads database (found walking up from `cwd`) is over threshold. Local
 * only -- no remote fetch on the launch path -- and never throws or blocks.
 * Null when there is nothing to say, no local .beads (the beads may live on
 * the members), or the supervisor already wrote it (ENV_SIZE_REPORTED).
 * @param {{ cwd?: string, env?: object, probe?: typeof probeBeadsSize, discover?: typeof discoverBeadsDir }} [opts]
 * @returns {Promise<string|null>}
 */
export async function beadsSizeLaunchLine(opts = {}) {
    const env = opts.env ?? process.env;
    if (env[ENV_SIZE_REPORTED] === '1') return null;
    try {
        const found = (opts.discover ?? discoverBeadsDir)({ cwd: opts.cwd ?? process.cwd() });
        if (!found) return null;
        const r = await (opts.probe ?? probeBeadsSize)({ beadsDir: found.beadsDir, env, skipRemote: true });
        if (!r || !r.message) return null;
        const tag = r.level === 'critical' ? 'CRITICAL' : r.level === 'warning' ? 'WARNING' : 'ERROR';
        return `[beads-size] ${tag}: ${r.message}`;
    } catch (err) {
        return `[beads-size] ERROR: beads database size check failed: ${err && err.message ? err.message : err}`;
    }
}

/**
 * The supervisor's cached size state: one check at start(), then one every
 * `intervalMs` (unref'd timer). Readers (health, dashboard, launch) only ever
 * read the cache -- they never trigger a measurement. Each check that is not
 * 'ok' logs exactly one WARNING line. stop() clears the timer, aborts an
 * in-flight check (the walk stops, a git child is killed) and resolves only
 * once that check has settled, so nothing it spawned or opened outlives the
 * supervisor.
 * @param {{
 *   getBeadsDir: () => string|null,
 *   getSyncRemote?: () => string|undefined,
 *   intervalMs?: number,
 *   probe?: typeof probeBeadsSize,
 *   log?: (line: string) => void,
 *   setInterval?: typeof setInterval,
 *   clearInterval?: typeof clearInterval,
 * }} deps
 */
export function createBeadsSizeMonitor(deps = {}) {
    const probe = deps.probe ?? probeBeadsSize;
    const log = deps.log ?? ((line) => console.warn(line));
    const setIntervalImpl = deps.setInterval ?? setInterval;
    const clearIntervalImpl = deps.clearInterval ?? clearInterval;
    const intervalMs = deps.intervalMs ?? resolveBeadsSizeIntervalMs();
    let current = null;
    let inFlight = null;
    let timer = null;
    let stopped = false;
    const controller = new AbortController();

    async function checkNow() {
        if (stopped) return current;
        if (inFlight) return inFlight;
        inFlight = (async () => {
            let r;
            try {
                r = await probe({
                    beadsDir: deps.getBeadsDir ? deps.getBeadsDir() : null,
                    ...(deps.getSyncRemote ? { syncRemote: deps.getSyncRemote() } : {}),
                    signal: controller.signal,
                });
            } catch (err) {
                // A stopped check is not a result: keep the last one.
                if (controller.signal.aborted) return current;
                // probeBeadsSize never throws; an injected probe might.
                r = { level: 'error', checkedAt: new Date().toISOString(), errors: [String(err && err.message ? err.message : err)], message: `beads database size check failed: ${err && err.message ? err.message : err}` };
            }
            if (controller.signal.aborted || (r && r.aborted)) return current;
            current = r;
            if (r && r.message) log(`[supervisor] WARNING: ${r.message}`);
            return r;
        })();
        try {
            return await inFlight;
        } finally {
            inFlight = null;
        }
    }

    return {
        name: 'beadsSize',
        get() { return current; },
        /** The launch/run-log warning text, or null when the last check was ok or none has finished. */
        getWarning() { return current && current.message ? current.message : null; },
        checkNow,
        start() {
            const first = checkNow();
            if (!timer && intervalMs > 0) {
                timer = setIntervalImpl(() => { checkNow(); }, intervalMs);
                if (timer && typeof timer.unref === 'function') timer.unref();
            }
            return first;
        },
        /** @returns {Promise<void>} settles once any in-flight check has stopped */
        async stop() {
            stopped = true;
            if (timer) { clearIntervalImpl(timer); timer = null; }
            controller.abort();
            const pending = inFlight;
            if (pending) { try { await pending; } catch { /* checkNow never rejects */ } }
        },
    };
}

/**
 * The /api/health `beadsSize` shape (null until the first check finishes).
 */
export function toBeadsSizeSummary(r) {
    if (!r) return null;
    return {
        level: r.level,
        checkedAt: r.checkedAt ?? null,
        localBytes: r.local ? r.local.bytes : null,
        localDir: r.local ? r.local.dir : null,
        beadsTotalBytes: r.beadsTotalBytes ?? null,
        remoteBytes: r.remote ? r.remote.bytes : null,
        remoteUrl: r.remote ? r.remote.url : null,
        remoteMeasuredAt: r.remote ? (r.remote.measuredAt ?? null) : null,
        warnBytes: r.warnBytes ?? null,
        criticalBytes: r.criticalBytes ?? null,
        playbookPath: r.playbook ? r.playbook.path : null,
        errors: Array.isArray(r.errors) ? r.errors : [],
        message: r.message ?? null,
    };
}
