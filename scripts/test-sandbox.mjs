// Test sandbox: every test process (vitest, node --test suites, and every node
// child they spawn) runs with HOME/USERPROFILE/APPDATA/LOCALAPPDATA/XDG dirs
// and APRA_FLEET_DATA_DIR pointing at a per-run temp dir, and refuses to run
// if any of them still resolves to the real user profile.
//
// Why: tests that fall back to os.homedir() (a module that computes
// ~/.apra-fleet/fleet.key at load, a spawned server or `apra-fleet start`
// child, a client probe without APRA_FLEET_DATA_DIR) silently operated on the
// developer's REAL installation: they rewrote fleet.key (invalidating member
// JWTs) and launched the installed binary. Per-test env discipline did not
// hold, so the sandbox is applied by the runners, not by individual tests.
//
// It also removes the beads workspace variables (BEADS_DIR, BEADS_DB, BD_DB):
// bd reads them before cwd, so a test's `bd` child would otherwise reach the
// developer's real beads database instead of the scratch dir the test built.
// And it turns bd usage metrics off (see METRICS_OPT_OUT_ENV).
//
// TMP/TEMP/TMPDIR point at one run-wide dir inside the sandbox root, created
// first and removed only with the root, after every child has exited. Git
// Bash (MSYS) maps /tmp once per Windows user, from the TMP of the first MSYS
// process, and keeps that mapping while any MSYS process lives: a test that
// hands bash a temp dir it later deletes breaks /tmp for every later Git Bash
// on the host. Tests that want private scratch use a subdir of this temp dir
// and never delete a dir they handed to a child as TMP/TEMP/TMPDIR.
//
// Entry points: scripts/run-all-tests.mjs (npm test), scripts/with-test-sandbox.mjs
// (package test scripts), tests/global-setup.ts (bare `npx vitest`). The
// guard (scripts/test-sandbox-guard.mjs) is preloaded into every node process
// via NODE_OPTIONS=--import.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { PROTECTED_DIRS_ENV } from './test-sandbox-write-guard.mjs';

export const SANDBOX_ROOT_ENV = 'APRA_TEST_SANDBOX_ROOT';
export const REAL_HOME_ENV = 'APRA_TEST_REAL_HOME';

const GUARD_URL = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'test-sandbox-guard.mjs')).href;

/** Env vars bd resolves its workspace from ahead of cwd. */
export const BEADS_WORKSPACE_ENV = ['BEADS_DIR', 'BEADS_DB', 'BD_DB'];

/**
 * Delete the beads workspace variables from `env` in place. Names are matched
 * case-insensitively: a plain object copy of the Windows environment keeps the
 * stored spelling (e.g. `Beads_Dir`), which bd still reads.
 * @param {Record<string, string|undefined>} env
 * @returns the same `env`
 */
export function dropBeadsWorkspaceEnv(env) {
    for (const k of Object.keys(env)) {
        if (BEADS_WORKSPACE_ENV.includes(k.toUpperCase())) delete env[k];
    }
    return env;
}

/**
 * Usage-metrics opt-outs set for every test process. Besides keeping test runs
 * out of bd's telemetry, they stop bd from leaving a detached `bd send-metrics`
 * child behind after a command: that child inherits the command's cwd (a
 * test's temp project dir), outlives bd by a few hundred ms, and on Windows
 * makes the test's own removal of that dir fail with EBUSY.
 */
export const METRICS_OPT_OUT_ENV = Object.freeze({ BD_DISABLE_METRICS: '1', DO_NOT_TRACK: '1' });

/** Set METRICS_OPT_OUT_ENV in `env` in place. @returns the same `env` */
export function disableToolMetrics(env) {
    Object.assign(env, METRICS_OPT_OUT_ENV);
    return env;
}

/** Per-user dirs under the real home that tests must never touch. */
const PROTECTED = ['.apra-fleet', '.apra-fleet-se', '.fleet-tasks', '.claude', '.claude.json', '.beads', '.gemini', '.codex', '.config', '.gitconfig'];

function norm(p) {
    const r = path.resolve(p);
    return process.platform === 'win32' ? r.toLowerCase() : r;
}

function inside(child, parent) {
    const c = norm(child);
    const p = norm(parent);
    return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

/**
 * Throws when this process would touch the real user profile: os.homedir()
 * is the real home, or a fleet data/home env var resolves into a protected
 * dir of the real home. No-op outside a sandbox (no real-home marker).
 * @param {Record<string, string|undefined>} [env]
 * @param {() => string} [homedir]
 */
export function assertNotRealProfile(env = process.env, homedir = os.homedir) {
    const real = env[REAL_HOME_ENV];
    if (!real) return;
    const problems = [];
    const home = homedir();
    if (norm(home) === norm(real)) problems.push(`os.homedir() is the real home (${home})`);
    for (const k of ['HOME', 'USERPROFILE']) {
        if (env[k] && norm(env[k]) === norm(real)) problems.push(`${k} is the real home (${env[k]})`);
    }
    for (const k of ['APRA_FLEET_DATA_DIR', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']) {
        const v = env[k];
        if (!v) continue;
        if (norm(v) === norm(real) || PROTECTED.some((d) => inside(v, path.join(real, d)))) {
            problems.push(`${k} points into the real profile (${v})`);
        }
    }
    if (problems.length) {
        throw new Error(
            `[test-sandbox] refusing to run: this test process would use the REAL user profile -- ${problems.join('; ')}. ` +
                'Tests must run inside the per-run sandbox (npm test / scripts/with-test-sandbox.mjs); ' +
                'never point HOME/USERPROFILE/APRA_FLEET_DATA_DIR back at the real home.',
        );
    }
}

/**
 * Dirs no sandboxed process may write into (scripts/test-sandbox-write-guard.mjs):
 * the git dir shared by the checkout the run starts in, the real profile's
 * protected dirs, and a data dir the caller had set.
 * @param {string} realHome
 * @param {string|undefined} realDataDir
 */
function protectedDirs(realHome, realDataDir) {
    const out = PROTECTED.map((d) => path.join(realHome, d));
    if (realDataDir) out.push(path.resolve(realDataDir));
    const common = findGitCommonDir(process.cwd());
    if (common) out.push(common);
    return out;
}

const runGit = (cwd, args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
    return r.status === 0 ? r.stdout.trim() : null;
};

/**
 * The git dir shared by the checkout `cwd` is in (for a linked worktree, the main
 * clone's .git), or null when `cwd` is in no checkout. Asks git, falling back to
 * a git without --path-format (before 2.31), then to reading the .git entries
 * when git cannot run. A .git found but not understood throws: the guard must
 * never go unprotected without a word.
 * @param {string} cwd
 * @param {(cwd: string, args: string[]) => string|null} [git]
 */
export function findGitCommonDir(cwd, git = runGit) {
    const absolute = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    // A git before 2.31 echoes the unknown option back instead of failing.
    if (absolute && !absolute.includes('--path-format')) return path.resolve(absolute);
    const relative = git(cwd, ['rev-parse', '--git-common-dir']);
    if (relative) return path.resolve(cwd, relative);
    for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
        const dotGit = path.join(dir, '.git');
        let st = null;
        try { st = fs.statSync(dotGit); } catch { st = null; }
        if (st?.isDirectory()) return dotGit;
        if (st?.isFile()) {
            const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
            if (!m) throw new Error(`[test-sandbox] cannot read ${dotGit}, so the checkout's git dir cannot be protected`);
            const gitDir = path.resolve(dir, m[1].trim());
            const commonFile = path.join(gitDir, 'commondir');
            return fs.existsSync(commonFile) ? path.resolve(gitDir, fs.readFileSync(commonFile, 'utf8').trim()) : gitDir;
        }
        if (path.dirname(dir) === dir) return null;
    }
}

/**
 * Longest sandbox root (bytes) on POSIX. Tests bind Unix sockets under the run
 * temp dir (<root>/t/...), and sun_path holds 104 bytes on macOS (108 on
 * Linux); an over-long path fails as a misleading EADDRINUSE. 40 bytes leaves
 * 60+ for the socket's own path below the root.
 */
export const MAX_POSIX_SANDBOX_ROOT_BYTES = 40;

/**
 * Where the sandbox root goes. Short names: the run's temp dir (<root>/t) is
 * every test's os.tmpdir(), and some tests build deep trees (Windows MAX_PATH)
 * or bind Unix sockets (POSIX sun_path) there. On POSIX that is /tmp when
 * writable (macOS's per-user TMPDIR is about 50 bytes long), else os.tmpdir().
 */
function sandboxBaseDir() {
    const real = (p) => { try { return fs.realpathSync.native(p); } catch { return p; } };
    if (process.platform !== 'win32') {
        try {
            fs.accessSync('/tmp', fs.constants.W_OK);
            return real('/tmp');
        } catch { /* fall back to os.tmpdir() */ }
    }
    return real(os.tmpdir());
}

/** Fails loudly when a POSIX sandbox root leaves too little room for a Unix socket path under it. */
export function assertUnixSocketRoom(root, platform = process.platform) {
    if (platform === 'win32') return;
    const bytes = Buffer.byteLength(root);
    if (bytes > MAX_POSIX_SANDBOX_ROOT_BYTES) {
        throw new Error(`[test-sandbox] sandbox root ${root} is ${bytes} bytes; at most ${MAX_POSIX_SANDBOX_ROOT_BYTES} leaves room ` +
            'for a Unix socket path under it (sun_path is 104 bytes on macOS). Make /tmp writable or set TMPDIR to a short dir.');
    }
}

/**
 * A profile under `base`: a home with AppData and XDG dirs and a neutral
 * .gitconfig, a fleet data dir and a sprint lock dir. Used for the run
 * (base = the sandbox root) and for each vitest test file (isolateTestFile).
 * @param {string} base
 */
function createProfileDirs(base) {
    const home = path.join(base, 'home');
    const dirs = {
        home,
        appdata: path.join(home, 'AppData', 'Roaming'),
        localappdata: path.join(home, 'AppData', 'Local'),
        xdgConfig: path.join(home, '.config'),
        xdgData: path.join(home, '.local', 'share'),
        data: path.join(base, 'fleet-data'),
        sprintLocks: path.join(base, 'sprint-locks'),
    };
    for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });
    // git and other tools read identity from the home dir: give tests a
    // neutral one instead of the developer's.
    fs.writeFileSync(path.join(home, '.gitconfig'),
        '[user]\n\tname = apra-fleet test\n\temail = test@apra-fleet.invalid\n[safe]\n\tdirectory = *\n[init]\n\tdefaultBranch = main\n');
    return dirs;
}

/** Point `env`'s home, per-user and fleet dirs at `dirs` (createProfileDirs). */
function pointEnvAtProfile(env, dirs) {
    env.HOME = dirs.home;
    env.USERPROFILE = dirs.home;
    if (process.platform === 'win32') {
        const parsed = path.parse(dirs.home);
        env.HOMEDRIVE = parsed.root.replace(/\\$/, '');
        env.HOMEPATH = dirs.home.slice(env.HOMEDRIVE.length);
    }
    env.APPDATA = dirs.appdata;
    env.LOCALAPPDATA = dirs.localappdata;
    env.XDG_CONFIG_HOME = dirs.xdgConfig;
    env.XDG_DATA_HOME = dirs.xdgData;
    env.APRA_FLEET_DATA_DIR = dirs.data;
    // fleet-sprint's pidfile locks default to <os tmpdir>/apra-fleet-sprint-locks;
    // keep every test (and env-inheriting child) out of the real tmpdir.
    env.APRA_FLEET_SPRINT_LOCK_DIR = dirs.sprintLocks;
}

/**
 * Give one test file its own profile inside the run's sandbox: a fresh
 * <root>/f<random> with its own home, per-user dirs, fleet data dir and
 * sprint lock dir, so test files can run in parallel without sharing
 * registry.json, fleet.key, ~/.claude.json or git config. TMP stays the
 * run's (see the header). Never deleted before the run ends: the sandbox
 * cleanup removes it with the root. Returns the profile dir.
 * @param {Record<string, string|undefined>} [env] mutated in place (normally process.env)
 */
export function isolateTestFile(env = process.env) {
    const root = env[SANDBOX_ROOT_ENV];
    if (!root || !fs.existsSync(root)) {
        throw new Error('[test-sandbox] isolateTestFile needs the run sandbox (ensureTestSandbox) first');
    }
    const base = fs.mkdtempSync(path.join(root, 'f'));
    pointEnvAtProfile(env, createProfileDirs(base));
    assertNotRealProfile(env);
    return base;
}

/**
 * Create (or reuse, when already inside one) the per-run sandbox, point
 * `env` at it and drop the beads workspace variables. Returns { root, created, cleanup }.
 * @param {Record<string, string|undefined>} [env] mutated in place (normally process.env)
 */
export function ensureTestSandbox(env = process.env) {
    dropBeadsWorkspaceEnv(env);
    disableToolMetrics(env);
    const existing = env[SANDBOX_ROOT_ENV];
    if (existing && fs.existsSync(existing)) {
        assertNotRealProfile(env);
        return { root: existing, created: false, cleanup: () => {} };
    }
    const realHome = env[REAL_HOME_ENV] || os.homedir();
    const root = fs.mkdtempSync(path.join(sandboxBaseDir(), 'aft-'));
    try { assertUnixSocketRoom(root); } catch (err) { fs.rmSync(root, { recursive: true, force: true }); throw err; }
    const tmp = path.join(root, 't');
    fs.mkdirSync(tmp, { recursive: true });
    const dirs = createProfileDirs(root);

    env[REAL_HOME_ENV] = realHome;
    env[SANDBOX_ROOT_ENV] = root;
    env[PROTECTED_DIRS_ENV] = JSON.stringify(protectedDirs(realHome, env.APRA_FLEET_DATA_DIR));
    pointEnvAtProfile(env, dirs);
    // One temp dir for the whole run (see the header): lives until cleanup.
    env.TMP = tmp;
    env.TEMP = tmp;
    env.TMPDIR = tmp;
    const opt = `--import=${GUARD_URL}`;
    if (!(env.NODE_OPTIONS || '').includes(opt)) env.NODE_OPTIONS = `${env.NODE_OPTIONS ? env.NODE_OPTIONS + ' ' : ''}${opt}`;
    assertNotRealProfile(env);
    return {
        root,
        created: true,
        cleanup: () => { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* best-effort */ } },
    };
}
