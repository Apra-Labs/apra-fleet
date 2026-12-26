// The launch fetches on every member of a multi-member sprint before the
// engine renews any git sign-in, and a minted token lives one hour. These
// tests run the REAL sprint process (bin/cli.mjs) against a fake fleet server
// whose members refuse the fetch until their sign-in is renewed.
//
// FALSIFICATION: without `onAuthFailure` in prepareLaunchTopology's call in
// bin/cli.mjs, "an expired sign-in ..." ends with "failed authentication".
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startFakeFleetServer } from './helpers/fake-fleet-server.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '../bin/cli.mjs');
const REFUSED = "fatal: Authentication failed for 'https://github.com/acme/widgets.git/'";
const GITHUB = 'https://github.com/acme/widgets.git';
const BITBUCKET = 'https://bitbucket.org/acme/widgets.git';

let root;
const cleanups = [];
before(async () => { root = await fsp.mkdtemp(path.join(os.tmpdir(), 'launch-sign-in-')); });
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
after(async () => { await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

const freePort = () => new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const portOpen = (port) => new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
});
const ran = (stdout, exitCode = 0, stderr = '') => ({
    content: [{ type: 'text', text: `Exit code: ${exitCode}\n${stdout}${stderr}` }],
    structuredContent: { exitCode, stdout, stderr },
});

/**
 * Launch a two-member sprint and wait until it is refused or its run begins.
 * `expired` members refuse every fetch until a provision_vcs_auth that succeeds.
 */
async function launch(name, { expired = [], origin = GITHUB, provider = 'github', type = 'remote', provision = () => ({ ok: true }) } = {}) {
    const dir = path.join(root, name);
    const dataDir = path.join(dir, 'data');
    await fsp.mkdir(path.join(dir, '.beads'), { recursive: true });
    const viewerPort = await freePort();
    const refused = new Set(expired);
    let began;
    const begun = new Promise((resolve) => { began = resolve; });
    const fleet = await startFakeFleetServer({
        dataDir, members: ['alice', 'bob'],
        // The run itself is not under test: its first command stays open.
        hold: async (tool) => {
            if (tool !== 'execute_command' || !(await portOpen(viewerPort))) return false;
            began('begun');
            return true;
        },
        respond: (tool, args) => {
            if (tool === 'member_detail') return { content: [{ type: 'text', text: JSON.stringify({ name: args.member_name, type, vcsProvider: provider }) }] };
            if (tool === 'provision_vcs_auth') {
                const structuredContent = provision(args);
                if (structuredContent.ok) refused.delete(args.member_name);
                return { content: [{ type: 'text', text: structuredContent.ok ? '[OK]' : '[FAIL] refused' }], structuredContent };
            }
            if (tool !== 'execute_command') return undefined;
            if (args.command === 'git remote get-url origin') return ran(origin);
            if (args.command.startsWith('git fetch origin ') && refused.has(args.member_name)) return ran('', 128, REFUSED);
            return undefined;
        },
    });
    cleanups.push(() => fleet.close());
    const env = { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, APRA_FLEET_DATA_DIR: dataDir, FLEET_SPRINT_FAILURE_GRACE_MS: '0' };
    for (const k of ['NODE_TEST_CONTEXT', 'APRA_FLEET_TRANSPORT', 'APRA_FLEET_SERVER_CMD', 'APRA_FLEET_SERVER_BIN']) delete env[k];
    const child = spawn(process.execPath, [CLI, '--issue', 'PROJ-1', '--members', 'alice,bob', '--branch', 'feat/x', '--base', 'main', '--viewer-port', String(viewerPort)],
        { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    const exited = new Promise((resolve) => child.once('close', (code) => resolve(code)));
    cleanups.push(async () => { if (child.exitCode === null) { child.kill('SIGKILL'); await exited; } });
    const end = await Promise.race([begun, exited]);
    const fetches = (member) => fleet.calls('execute_command').filter((c) => c.args.member_name === member && c.args.command.startsWith('git fetch ')).length;
    return { end, output, fetches, provisions: fleet.calls('provision_vcs_auth').map((c) => c.args), details: fleet.calls('member_detail').length };
}

test('an expired sign-in is renewed once, on that member only, and the launch goes on', { timeout: 60_000 }, async () => {
    const r = await launch('expired', { expired: ['bob'] });
    assert.equal(r.end, 'begun', r.output);
    assert.deepEqual(r.provisions.map((a) => [a.member_name, a.provider, a.git_access, a.repos]), [['bob', 'github', 'push', ['acme/widgets']]]);
    assert.equal(r.fetches('bob'), 3, 'base refused, base again, sprint branch');
    assert.equal(r.fetches('alice'), 2);
});

test('a launch whose sign-ins work renews nothing and asks for nothing more', { timeout: 60_000 }, async () => {
    const r = await launch('works');
    assert.equal(r.end, 'begun', r.output);
    assert.deepEqual([r.provisions.length, r.fetches('alice'), r.fetches('bob')], [0, 2, 2]);
});

test('a sign-in that cannot be renewed keeps the refusal text', { timeout: 60_000 }, async () => {
    const r = await launch('unrenewable', { expired: ['bob'], provision: () => ({ ok: false, reason: 'mint_failed' }) });
    assert.equal(r.end, 1, r.output);
    assert.equal(r.provisions.length, 1);
    assert.equal(r.fetches('bob'), 1, 'no second fetch when nothing was renewed');
    assert.match(r.output, /member 'bob': fetch of 'main' from origin failed authentication \(.*\) -- fix: re-provision the member's VCS credential \(provision_vcs_auth\) and relaunch/);
});

test('a local member whose sign-in cannot be minted is never provisioned', { timeout: 60_000 }, async () => {
    const r = await launch('local-pat', { expired: ['bob'], origin: BITBUCKET, provider: 'bitbucket', type: 'local' });
    assert.equal(r.end, 1, r.output);
    assert.equal(r.provisions.length, 0);
    assert.match(r.output, /member 'bob': fetch of 'main' from origin failed authentication/);
});
