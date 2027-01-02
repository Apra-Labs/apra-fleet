// Launches the REAL sprint process (bin/cli.mjs) against a fake fleet server
// whose members can refuse a fetch until their sign-in is renewed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startFakeFleetServer } from './fake-fleet-server.mjs';
import { answerVersionProbe } from './pinned-tool-versions.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../bin/cli.mjs');
export const REFUSED = "fatal: Authentication failed for 'https://github.com/acme/widgets.git/'";
export const GITHUB = 'https://github.com/acme/widgets.git';
/** A credential as member_detail reports it: with an expiry the App made it, without one a person deployed it. */
export const credential = (over = {}) => ({ label: 'github', provider: 'github', scopeUrl: 'https://github.com', expiresAt: '2026-01-01T00:00:00Z', memberScoped: true, ...over });

let root;
const cleanups = [];
/** End what the launches of one test left running. */
export async function endLaunches() { for (const c of cleanups.splice(0).reverse()) await c(); }
export async function removeLaunchDirs() { if (root) await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }

const freePort = () => new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const portOpen = (port) => new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
});
export const ran = (stdout, exitCode = 0, stderr = '') => ({
    content: [{ type: 'text', text: `Exit code: ${exitCode}\n${stdout}${stderr}` }],
    structuredContent: { exitCode, stdout, stderr },
});

/** What a member with pinned tools and a beads database answers. */
function healthy(command) {
    const version = answerVersionProbe(command);
    if (version) return ran(version.output);
    if (command === 'bd where --json') return ran(JSON.stringify({ path: '/w/.beads', prefix: 'PROJ', database_path: '/w/.beads/embeddeddolt' }));
    if (command.startsWith('bd config get sync.remote')) return ran(JSON.stringify({ key: 'sync.remote', value: 'git+https://github.com/acme/widgets.git' }));
    if (command.startsWith('git rev-parse --verify')) return ran('', 1);
    return undefined;
}

/**
 * Launch a sprint (two members) and wait until it is refused or its run begins.
 * `expired` members refuse every fetch until a provision_vcs_auth that succeeds.
 * `credentials` is every member's record, by default an expired App token.
 * With `goOn` the run itself continues, with members that have their tools and
 * beads in order, and it is waited for until it ends. `server` (tool, args)
 * answers a call in place of all this; undefined leaves it. `extraArgs` and
 * `extraEnv` are added to the command line and the environment.
 */
export async function launchSprint(name, { expired = [], refusal = REFUSED, credentials = [credential()], origin = GITHUB, provider = 'github', type = 'remote', provision = () => ({ ok: true }), members = ['alice', 'bob'], roleMap, goOn = false, whileHeld, server, extraArgs = [], extraEnv = {} } = {}) {
    root ??= await fsp.mkdtemp(path.join(os.tmpdir(), 'launch-sign-in-'));
    const dir = path.join(root, name);
    const dataDir = path.join(dir, 'data');
    await fsp.mkdir(path.join(dir, '.beads'), { recursive: true });
    const viewerPort = await freePort();
    const refused = new Set(expired);
    let began;
    const begun = new Promise((resolve) => { began = resolve; });
    let release;
    const released = new Promise((resolve) => { release = resolve; });
    const fleet = await startFakeFleetServer({
        dataDir, members: [...new Set([...members, ...Object.values(roleMap ?? {}).flat()])],
        // The run itself is not under test: its first command stays open.
        // An open port alone proves nothing: a test beside this one may have taken it.
        hold: async (tool) => {
            if (tool !== 'execute_command' || !output.includes('Starting fleet-sprint') || !(await portOpen(viewerPort))) return false;
            if (goOn) return false;
            began('begun');
            if (!whileHeld) return true;
            await released;
            return false;
        },
        respond: async (tool, args) => {
            const own = await server?.(tool, args);
            if (own) return own;
            if (tool === 'member_detail') return { content: [{ type: 'text', text: JSON.stringify({ name: args.member_name, type, vcsProvider: provider, vcsCredentials: credentials }) }] };
            if (tool === 'credential_store_list') return { content: [{ type: 'text', text: JSON.stringify([{ name: 'bitbucket_api_token' }, { name: 'azdevops_pat' }]) }] };
            if (tool === 'provision_vcs_auth') {
                const structuredContent = provision(args);
                if (structuredContent.ok) refused.delete(args.member_name);
                return { content: [{ type: 'text', text: structuredContent.ok ? '[OK]' : '[FAIL] refused' }], structuredContent };
            }
            if (tool !== 'execute_command') return undefined;
            if (args.command === 'git remote get-url origin') return ran(origin);
            if (args.command.startsWith('git fetch origin ') && refused.has(args.member_name)) return ran('', 128, refusal);
            return goOn || whileHeld ? healthy(args.command) : undefined;
        },
    });
    cleanups.push(() => fleet.close());
    const env = { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, APRA_FLEET_DATA_DIR: dataDir, APRA_FLEET_SPRINT_LOCK_DIR: await fsp.mkdtemp(path.join(dir, 'locks-')), FLEET_SPRINT_FAILURE_GRACE_MS: '0', ...extraEnv };
    for (const k of ['NODE_TEST_CONTEXT', 'APRA_FLEET_TRANSPORT', 'APRA_FLEET_SERVER_CMD', 'APRA_FLEET_SERVER_BIN']) delete env[k];
    const child = spawn(process.execPath, [CLI, '--issue', 'PROJ-1', '--members', members.join(','), ...(roleMap ? ['--role-map', JSON.stringify(roleMap)] : []), '--branch', 'feat/x', '--base', 'main', '--viewer-port', String(viewerPort), ...extraArgs],
        { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    const exited = new Promise((resolve) => child.once('close', (code) => resolve(code)));
    cleanups.push(async () => { if (child.exitCode === null) { child.kill('SIGKILL'); await exited; } });
    const end = await Promise.race([begun, exited]);
    if (whileHeld && end === 'begun') await whileHeld({ fleet, viewerPort, release, refused, output: () => output });
    const fetches = (member) => fleet.calls('execute_command').filter((c) => c.args.member_name === member && c.args.command.startsWith('git fetch ')).length;
    return { dataDir, end, exitCode: child.exitCode, output, fetches, provisions: fleet.calls('provision_vcs_auth').map((c) => c.args), log: fleet.log.filter((e) => e.type === 'call').map((e) => `${e.tool} ${e.args.member_name ?? ''} ${e.args.command ?? ''}`.slice(0, 200)) };
}

/** Pause the run, let `expired` (names, or a function that does it) lapse meanwhile, resume, and wait for `done`. */
export function pauseAndResume(expired, done) {
    return async ({ fleet, viewerPort, release, refused, output }) => {
        const post = (route) => fetch(`http://127.0.0.1:${viewerPort}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' } })
            .then((res) => assert.equal(res.status, 200))
            .catch((err) => { throw new Error(`${route}: ${err.message}\n${output()}`); });
        const waitFor = async (what, cond) => {
            for (let i = 0; i < 400; i++) {
                if (cond()) return;
                await new Promise((r) => { setTimeout(r, 50); });
            }
            throw new Error(`timed out waiting for ${what}\n${output()}`);
        };
        const released = () => fleet.calls('member_reservation').filter((c) => c.args.action === 'release').length;
        await post('/pause');
        release();
        await waitFor('the pause', () => released() === 2);
        if (typeof expired === 'function') await expired();
        else for (const m of expired) refused.add(m);
        await post('/resume');
        await waitFor('the resume', () => done(output()));
    };
}
