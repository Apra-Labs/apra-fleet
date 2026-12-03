// Shared pieces of the real-bd flattened-remote recovery tests
// (beads-flatten-recovery-real-bd.test.mjs and
// beads-flatten-conflict-recovery-real-bd.test.mjs): the skip rule, the
// hermetic sandbox, command runners and the engine stub that runs every
// member command for real in a sandbox clone.
//
// Hermetic: HOME, USERPROFILE, GIT_CONFIG_GLOBAL and TMPDIR point into one
// temp sandbox; no network. ASCII only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec, spawnSync } from 'node:child_process';

import { getSeCommands } from '../../fleet-sprint/se-os-commands.mjs';
import { bdChildEnv } from './bd-replay.mjs';

export function bdAvailable() {
    // A PATH lookup, not `bd version`: any bd invocation records state under
    // the invoking HOME, and these tests must leave nothing outside their sandbox.
    const names = process.platform === 'win32' ? ['bd.exe', 'bd.cmd', 'bd'] : ['bd'];
    for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
        if (!dir) continue;
        for (const name of names) {
            try {
                if (fs.statSync(path.join(dir, name)).isFile()) return true;
            } catch { /* not here */ }
        }
    }
    return false;
}
export const SKIP = bdAvailable() ? false : 'requires a real bd binary on PATH';

// The member shell this host's exec() hands the command string to.
export const SHELL = process.platform === 'win32'
    ? getSeCommands({ os: 'windows', shell: 'powershell' })
    : getSeCommands({ os: process.platform === 'darwin' ? 'darwin' : 'linux', shell: 'bash' });

/** A temp sandbox owning HOME/USERPROFILE/GIT_CONFIG_GLOBAL/TMPDIR, with the
 *  named clone directories (not created). The root is one short directory
 *  under the OS temp dir: dolt's git remote cache inside .beads is deep. */
export function createSandbox(names = ['A', 'B'], prefix = 'fr-') {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    const home = path.join(root, 'home');
    const tmp = path.join(root, 'tmp');
    fs.mkdirSync(home);
    fs.mkdirSync(tmp);
    const env = {
        ...bdChildEnv(),
        HOME: home,
        USERPROFILE: home,
        GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'),
        GIT_CONFIG_NOSYSTEM: '1',
        TMPDIR: tmp,
        TEMP: tmp,
        TMP: tmp,
        BD_NON_INTERACTIVE: '1',
        GIT_TERMINAL_PROMPT: '0',
    };
    delete env.BEADS_ACTOR;
    const dirs = Object.fromEntries(names.map((n) => [n, path.join(root, n)]));
    return { root, env, dirs, remote: path.join(root, 'remote.git') };
}

/** Assert the sandbox owns every HOME-like variable, inside the OS temp dir. */
export function assertSandboxOwnsEnv(sb) {
    const tmpRoot = fs.realpathSync(os.tmpdir());
    for (const key of ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'TMPDIR']) {
        assert.ok(sb.env[key].startsWith(sb.root + path.sep), `${key}=${sb.env[key]} is inside the sandbox`);
        assert.ok(sb.env[key].startsWith(tmpRoot), `${key} is a temp path`);
    }
}

/** Git identity and (on Windows) core.longpaths in the sandbox's global config,
 *  then a bare remote; returns its file:// url. */
export async function initRemote(sb, name = 'Flatten Recovery') {
    await runOrThrow(sb, `git config --global user.name "${name}"`, sb.root);
    await runOrThrow(sb, 'git config --global user.email flatten-recovery@test.local', sb.root);
    await runOrThrow(sb, 'git config --global commit.gpgsign false', sb.root);
    // dolt's git remote cache inside .beads passes MAX_PATH on Windows; this
    // is the member-side fix the product names on that failure (longPathHint).
    if (process.platform === 'win32') await runOrThrow(sb, 'git config --global core.longpaths true', sb.root);
    await runOrThrow(sb, `git init -q --bare -b main "${sb.remote}"`, sb.root);
    return `file://${sb.remote.split(path.sep).join('/')}`;
}

export function run(cmd, cwd, env) {
    return new Promise((resolve) => {
        exec(cmd, { cwd, env, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
            resolve({ ok: !err, stdout: stdout || '', stderr: stderr || '', err });
        });
    });
}

export async function runOrThrow(sb, cmd, cwd) {
    const r = await run(cmd, cwd, sb.env);
    if (!r.ok) throw new Error(`sandbox setup: '${cmd}' failed in ${cwd}:\n${r.stdout}${r.stderr}`);
    return r.stdout.trim();
}

export const createBead = async (sb, title, dir, extra = '') => (await runOrThrow(sb, `bd create "${title}" -t task --silent${extra ? ` ${extra}` : ''}`, dir)).split(/\s+/).pop();

export async function issueIds(sb, dir) {
    const rows = JSON.parse(await runOrThrow(sb, 'bd list --all --limit 0 --json --brief', dir));
    return rows.map((r) => r.id).sort();
}

export const pause = (ms) => new Promise((r) => setTimeout(r, ms));
export const bdJson = async (sb, cmd, dir) => JSON.parse(await runOrThrow(sb, cmd, dir));
export const topLevel = (dir) => fs.readdirSync(dir);

/** The engine's command() for the sandbox: member_name picks the clone. */
export function engineFor(sb) {
    const calls = [];
    const logs = [];
    const command = async (cmd, opts = {}) => {
        const cwd = sb.dirs[opts.member_name];
        assert.ok(cwd, `command for an unknown member '${opts.member_name}': ${cmd}`);
        calls.push(cmd);
        const res = await run(cmd, cwd, sb.env);
        const output = `${res.stdout}${res.ok ? '' : res.stderr}`;
        if (opts.failSoft) return { ok: res.ok, output, error: res.ok ? null : (res.stderr || res.stdout || 'command failed').trim() };
        if (!res.ok) throw new Error(`[Command Failed] ${cmd}: ${res.stderr || res.stdout}`);
        return res.stdout;
    };
    const gateOpts = { command, log: (l) => logs.push(l), sleep: async () => {}, flattenRecovery: async () => SHELL };
    return { calls, logs, gateOpts };
}

/** Remove every sandbox and assert nothing outlives the file: no sandbox
 *  directory and (where ps exists) no process still running in one. */
export function removeSandboxes(sandboxes) {
    for (const root of sandboxes) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    for (const root of sandboxes) assert.ok(!fs.existsSync(root), `sandbox ${root} was removed`);
    if (process.platform !== 'win32') {
        const ps = spawnSync('ps', ['-eo', 'args='], { encoding: 'utf8' });
        if (!ps.error && ps.status === 0) {
            const left = ps.stdout.split('\n').filter((l) => sandboxes.some((root) => l.includes(root)));
            assert.deepEqual(left, [], 'no process left running in a sandbox');
        }
    }
}
