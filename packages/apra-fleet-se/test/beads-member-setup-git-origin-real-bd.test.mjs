// Member beads set-up against the REAL pinned bd when the beads remote is
// `git+<url of the project's own git origin>` (beads on refs/dolt/data of the
// origin -- the standard layout). The backlog member A pushes its beads there;
// B (a clone of the origin WITH a beads database but no sync.remote) and C (a
// clone with NO database) are set up by the real verifyBeadsIdentity ->
// setupMemberBeads, every member command running for real in that member's
// work folder.
//
// Expected: both cases finish with no BeadsIdentityError, `bd dolt remote list`
// on the member shows origin = the beads remote, and a following `bd dolt
// pull` succeeds. Without the --allow-git-origin on `bd dolt remote add`, bd
// refuses with 'matches the git origin' (case B fails) -- checked locally once
// by reverting the impl change. `bd bootstrap --yes` (case C) is not guarded.
//
// Hermetic: HOME, USERPROFILE, GIT_CONFIG_GLOBAL and TMPDIR point into one
// short temp sandbox (Windows MAX_PATH), removed afterwards. Skips when no bd
// binary is on PATH. ASCII only.

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec } from 'node:child_process';

import { verifyBeadsIdentity } from '../fleet-sprint/beads-identity-check.mjs';
import { invalidateSyncRemoteCache, clearLastSyncedTip, clearTipProbeFailures, clearDegradedSyncRecords } from '../fleet-sprint/dolt-sync.mjs';
import { getSeCommands } from '../fleet-sprint/se-os-commands.mjs';
import { bdChildEnv } from './helpers/bd-replay.mjs';
import { scaledTimeout } from './helpers/scaled-timeout.mjs';
import { TEST_CONCURRENCY } from './helpers/test-concurrency.mjs';

function bdAvailable() {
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
const SKIP = bdAvailable() ? false : 'requires a real bd binary on PATH';

const SHELL = process.platform === 'win32'
    ? getSeCommands({ os: 'windows', shell: 'powershell' })
    : getSeCommands({ os: process.platform === 'darwin' ? 'darwin' : 'linux', shell: 'bash' });

function createSandbox() {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'go-')));
    const home = path.join(root, 'h');
    const tmp = path.join(root, 't');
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
    return { root, env, dirs: { A: path.join(root, 'A'), B: path.join(root, 'B'), C: path.join(root, 'C') }, remote: path.join(root, 'o.git') };
}

function run(cmd, cwd, env) {
    return new Promise((resolve) => {
        exec(cmd, { cwd, env, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
            resolve({ ok: !err, stdout: stdout || '', stderr: stderr || '', err });
        });
    });
}

async function runOrThrow(sb, cmd, cwd) {
    const r = await run(cmd, cwd, sb.env);
    if (!r.ok) throw new Error(`sandbox setup: '${cmd}' failed in ${cwd}:\n${r.stdout}${r.stderr}`);
    return r.stdout.trim();
}

// A: backlog clone of the origin with beads pushed to git+<origin>. B: clone
// with a database but no sync.remote and no dolt remote. C: clone with no
// database at all.
async function buildScenario() {
    const sb = createSandbox();
    const { A, B, C } = sb.dirs;
    await runOrThrow(sb, 'git config --global user.name "Git Origin"', sb.root);
    await runOrThrow(sb, 'git config --global user.email git-origin@test.local', sb.root);
    await runOrThrow(sb, 'git config --global commit.gpgsign false', sb.root);
    if (process.platform === 'win32') await runOrThrow(sb, 'git config --global core.longpaths true', sb.root);
    await runOrThrow(sb, `git init -q --bare -b main "${sb.remote}"`, sb.root);
    const url = `file://${sb.remote.split(path.sep).join('/')}`;
    const beadsRemote = `git+${url}`;
    fs.mkdirSync(A);
    await runOrThrow(sb, 'git init -q -b main', A);
    await runOrThrow(sb, `git remote add origin "${url}"`, A);
    await runOrThrow(sb, 'git commit -q --allow-empty -m init', A);
    await runOrThrow(sb, 'git push -q origin main', A);
    await runOrThrow(sb, 'bd init --prefix go', A);
    // The backlog accepts the git-origin beads remote (the standard layout).
    await runOrThrow(sb, `bd config set sync.remote ${beadsRemote}`, A);
    await runOrThrow(sb, 'bd create "from A" -t task --silent', A);
    await runOrThrow(sb, 'bd dolt push', A);

    fs.mkdirSync(B);
    await runOrThrow(sb, `git clone -q "${url}" .`, B);
    fs.mkdirSync(path.join(B, '.beads'));
    fs.writeFileSync(path.join(B, '.beads', 'config.yaml'), `sync.remote: "${beadsRemote}"
`);
    await runOrThrow(sb, 'bd bootstrap --yes', B);
    // B keeps its cloned database but loses every trace of the remote.
    await runOrThrow(sb, 'bd config unset sync.remote', B);
    await runOrThrow(sb, 'bd dolt remote remove origin', B);
    fs.rmSync(path.join(B, '.beads', 'config.local.yaml'), { force: true });

    fs.mkdirSync(C);
    await runOrThrow(sb, `git clone -q "${url}" .`, C);
    return { sb, url, beadsRemote };
}

function launch(sb, beadsRemote, url, members) {
    const calls = [];
    const logs = [];
    const command = async (cmd, opts = {}) => {
        const cwd = sb.dirs[opts.member_name];
        assert.ok(cwd, `command for an unknown member '${opts.member_name}': ${cmd}`);
        calls.push({ member: opts.member_name, cmd });
        const res = await run(cmd, cwd, sb.env);
        const output = `${res.stdout}${res.ok ? '' : res.stderr}`;
        if (opts.failSoft) return { ok: res.ok, output, error: res.ok ? null : (res.stderr || res.stdout || 'command failed').trim() };
        if (!res.ok) throw new Error(`[Command Failed] ${cmd}: ${res.stderr || res.stdout}`);
        return res.stdout;
    };
    const verify = () => verifyBeadsIdentity({
        command,
        log: (l) => logs.push(l),
        backlogMember: 'A',
        members,
        expected: { prefix: 'go', syncRemote: beadsRemote, repoRemote: url },
        memberShell: async () => SHELL,
    });
    return { calls, logs, verify };
}

describe('member beads set-up with a git+ beads remote equal to the git origin, real bd', { skip: SKIP, concurrency: false }, () => {
    const budget = scaledTimeout(240_000, { concurrency: TEST_CONCURRENCY });
    const sandboxes = [];
    after(() => {
        for (const root of sandboxes) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        for (const root of sandboxes) assert.ok(!fs.existsSync(root), `sandbox ${root} was removed`);
    });

    test('the sandbox owns HOME, USERPROFILE and GIT_CONFIG_GLOBAL', () => {
        const sb = createSandbox();
        sandboxes.push(sb.root);
        for (const key of ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'TMPDIR']) {
            assert.ok(sb.env[key].startsWith(sb.root + path.sep), `${key}=${sb.env[key]} is inside the sandbox`);
        }
    });

    for (const [member, label] of [['B', 'a database but no sync.remote'], ['C', 'no database']]) {
        test(`member with ${label}: set up, dolt origin = the beads remote, a following pull works`, { timeout: budget }, async () => {
            invalidateSyncRemoteCache(); clearLastSyncedTip(); clearTipProbeFailures(); clearDegradedSyncRecords();
            const { sb, url, beadsRemote } = await buildScenario();
            sandboxes.push(sb.root);
            const l = launch(sb, beadsRemote, url, [member]);
            const res = await l.verify();
            assert.deepEqual(res.setUp, [member], l.logs.join('\n'));
            const remotes = JSON.parse(await runOrThrow(sb, 'bd dolt remote list --json', sb.dirs[member]));
            const origin = remotes.find((r) => r.name === 'origin');
            assert.ok(origin, JSON.stringify(remotes));
            assert.equal(String(origin.url).replace(/^git\+/, ''), url, JSON.stringify(remotes));
            await runOrThrow(sb, 'bd dolt pull', sb.dirs[member]);
            const ids = JSON.parse(await runOrThrow(sb, 'bd list --all --limit 0 --json --brief', sb.dirs[member]));
            assert.ok(ids.length >= 1, 'the member reads the backlog beads');
            if (member === 'B') {
                assert.ok(l.calls.some((c) => c.member === 'B' && /^bd dolt remote add origin --allow-git-origin /.test(c.cmd)), JSON.stringify(l.calls));
            }
        });
    }
});
