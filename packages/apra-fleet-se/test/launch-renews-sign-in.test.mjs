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
import { whyNotAppSignIn } from '../fleet-sprint/app-sign-in-renewal.mjs';
import { createSignInRetry } from '../fleet-sprint/git-topology.mjs';
import { answerVersionProbe } from './helpers/pinned-tool-versions.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '../bin/cli.mjs');
const REFUSED = "fatal: Authentication failed for 'https://github.com/acme/widgets.git/'";
const GITHUB = 'https://github.com/acme/widgets.git';
const DENIED = "fatal: unable to access 'https://github.com/acme/widgets.git/': The requested URL returned error: 403";
const UNEXPLAINED = "fatal: detected dubious ownership in repository at '/w/widgets'";
const AZURE = 'https://dev.azure.com/acme/widgets/_git/widgets';
const PAST = '2026-01-01T00:00:00Z';
/** A credential as member_detail reports it: with an expiry the App made it, without one a person deployed it. */
const credential = (over = {}) => ({ label: 'github', provider: 'github', scopeUrl: 'https://github.com', expiresAt: PAST, memberScoped: true, ...over });
const BY_HAND = [credential({ expiresAt: null })];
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
 * beads in order, and it is waited for until it ends.
 */
async function launch(name, { expired = [], refusal = REFUSED, credentials = [credential()], origin = GITHUB, provider = 'github', type = 'remote', provision = () => ({ ok: true }), members = ['alice', 'bob'], roleMap, goOn = false, whileHeld } = {}) {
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
        hold: async (tool) => {
            if (tool !== 'execute_command' || !(await portOpen(viewerPort))) return false;
            if (goOn) return false;
            began('begun');
            if (!whileHeld) return true;
            await released;
            return false;
        },
        respond: (tool, args) => {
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
    const env = { ...process.env, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, APRA_FLEET_DATA_DIR: dataDir, FLEET_SPRINT_FAILURE_GRACE_MS: '0' };
    for (const k of ['NODE_TEST_CONTEXT', 'APRA_FLEET_TRANSPORT', 'APRA_FLEET_SERVER_CMD', 'APRA_FLEET_SERVER_BIN']) delete env[k];
    const child = spawn(process.execPath, [CLI, '--issue', 'PROJ-1', '--members', members.join(','), ...(roleMap ? ['--role-map', JSON.stringify(roleMap)] : []), '--branch', 'feat/x', '--base', 'main', '--viewer-port', String(viewerPort)],
        { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    const exited = new Promise((resolve) => child.once('close', (code) => resolve(code)));
    cleanups.push(async () => { if (child.exitCode === null) { child.kill('SIGKILL'); await exited; } });
    const end = await Promise.race([begun, exited]);
    if (whileHeld && end === 'begun') await whileHeld({ fleet, viewerPort, release, refused, output: () => output });
    const fetches = (member) => fleet.calls('execute_command').filter((c) => c.args.member_name === member && c.args.command.startsWith('git fetch ')).length;
    return { end, output, fetches, provisions: fleet.calls('provision_vcs_auth').map((c) => c.args), log: fleet.log.filter((e) => e.type === 'call').map((e) => `${e.tool} ${e.args.member_name ?? ''} ${e.args.command ?? ''}`.slice(0, 200)) };
}

test('an expired sign-in is renewed once, on that member only, and the launch goes on', { timeout: 60_000 }, async () => {
    const r = await launch('expired', { expired: ['bob'] });
    assert.equal(r.end, 'begun', r.output);
    assert.deepEqual(r.provisions.map((a) => [a.member_name, a.provider, a.git_access, a.repos, a.gh_login]), [['bob', 'github', 'push', ['acme/widgets'], false]]);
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

const failed = /Sprint failed: CommandError: \[Command Failed\] Exit code 128: Exit code: 128\s+fatal: Authentication failed/;
const deployerOnly = { members: ['alice'], roleMap: { deployer: ['carol'] }, goOn: true };

// FALSIFICATION: without `onAuthFailure` in the phase's call in runner.js the run
// ends at carol's first fetch and nothing is renewed for carol.
test('Ensure Sprint Branch renews the expired sign-in of a member that only deploys', { timeout: 60_000 }, async () => {
    const r = await launch('deployer', { ...deployerOnly, expired: ['carol'] });
    assert.deepEqual(r.provisions.filter((a) => a.member_name === 'carol').map((a) => a.gh_login), [false], r.output);
    assert.equal(r.fetches('carol'), 3, 'base refused, base again, sprint branch');
    const before = r.log.slice(0, r.log.findIndex((l) => l.startsWith('execute_command carol git fetch')));
    assert.equal(before.filter((l) => l.startsWith('execute_command alice git fetch')).length, 2, before.join('\n'));
    assert.ok(r.log.some((l) => l.startsWith('execute_command carol git checkout -B feat/x')), r.log.join('\n'));
    assert.doesNotMatch(r.output, failed);
});

test('Ensure Sprint Branch: a renewal that fails keeps the failure', { timeout: 60_000 }, async () => {
    const r = await launch('deployer-unrenewable', { ...deployerOnly, expired: ['carol'], provision: (a) => ({ ok: a.member_name !== 'carol', reason: 'mint_failed' }) });
    assert.match(r.output, failed);
    assert.equal(r.fetches('carol'), 1);
});

/** Pause the run, let `expired` lapse meanwhile, resume, and wait for `done`. */
function pauseAndResume(expired, done) {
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
        for (const m of expired) refused.add(m);
        await post('/resume');
        await waitFor('the resume', () => done(output()));
    };
}

// FALSIFICATION: without `onAuthFailure` in resyncReacquiredMember's call in
// bin/cli.mjs the resume is blocked and the run stays paused.
test('a resume renews a sign-in that expired during the pause', { timeout: 60_000 }, async () => {
    const r = await launch('resume', { whileHeld: pauseAndResume(['bob'], (out) => /member 'bob' re-synced|resume failed/.test(out)) });
    assert.match(r.output, /member 'bob' re-synced/);
    assert.doesNotMatch(r.output, /resume failed/);
    // Up to bob's last resume fetch: the resumed run goes on and may renew by itself.
    const isFetch = (l, m) => l.startsWith(`execute_command ${m} git fetch `);
    const at = r.log.map((l, i) => (isFetch(l, 'bob') ? i : -1)).filter((i) => i >= 0);
    assert.ok(at.length >= 2 + 3, 'at launch, then base refused, base again, sprint branch');
    const upTo = r.log.slice(0, at[4] + 1);
    assert.equal(upTo.filter((l) => isFetch(l, 'alice')).length, 2 + 2);
    assert.deepEqual(upTo.filter((l) => l.startsWith('provision_vcs_auth ')).map((l) => l.trim()), ['provision_vcs_auth bob']);
    assert.equal(r.provisions[0].gh_login, false, 'the gh login of the member is left alone');
});

test('a resume whose renewal fails stays paused with the same text', { timeout: 60_000 }, async () => {
    const r = await launch('resume-unrenewable', {
        provision: () => ({ ok: false, reason: 'mint_failed' }),
        whileHeld: pauseAndResume(['bob'], (out) => /re-synced[^]*re-synced|resume barrier failed/.test(out)),
    });
    assert.match(r.output, /\[resume-resync\] 'git fetch origin main --quiet' failed on member 'bob': .*[^]*Authentication failed/);
    assert.equal(r.fetches('bob'), 2 + 1);
});

test('createSignInRetry renews for an authentication failure only, and at most once', async () => {
    let renewals = 0;
    const retry = () => createSignInRetry({ member: 'm1', onAuthFailure: async () => { renewals += 1; } });
    for (const error of ["fatal: couldn't find remote ref feat/x", 'fatal: Could not resolve host: github.com', 'something git does not explain']) {
        let attempts = 0;
        const res = { ok: false, error };
        assert.equal(await retry()('git fetch', async () => { attempts += 1; return res; }), res);
        assert.equal(attempts, 1, error);
    }
    assert.equal(renewals, 0);
    const refusing = retry();
    let attempts = 0;
    const refuse = async () => { attempts += 1; throw new Error(REFUSED); };
    await assert.rejects(refusing('git fetch', refuse), { message: REFUSED });
    await assert.rejects(refusing('git fetch', refuse), { message: REFUSED });
    assert.equal(renewals, 1);
    assert.equal(attempts, 3);
});

// FALSIFICATION: without the `why` check in createAppSignInRenewal each of
// these, and "a member without any recorded sign-in", sees a renewal.
for (const [code, refusal] of [['401', REFUSED], ['403', DENIED]]) {
    test(`launch: a token deployed by hand and refused with ${code} is not replaced`, { timeout: 60_000 }, async () => {
        const r = await launch(`hand-${code}`, { expired: ['bob'], refusal, credentials: BY_HAND });
        assert.equal(r.end, 1, r.output);
        assert.deepEqual([r.provisions.length, r.fetches('bob')], [0, 1]);
        assert.match(r.output, /member 'bob': fetch of 'main' from origin failed authentication/);
    });

    test(`deployer-only: a token deployed by hand and refused with ${code} is not replaced`, { timeout: 60_000 }, async () => {
        const r = await launch(`hand-deployer-${code}`, { ...deployerOnly, expired: ['carol'], refusal, credentials: BY_HAND });
        assert.deepEqual([r.provisions.filter((a) => a.member_name === 'carol').length, r.fetches('carol')], [0, 1]);
        assert.ok(r.output.includes(`Sprint failed: CommandError: [Command Failed] Exit code 128: Exit code: 128\n${refusal}`), r.output);
    });

    test(`resume: a token deployed by hand and refused with ${code} is not replaced`, { timeout: 60_000 }, async () => {
        const r = await launch(`hand-resume-${code}`, {
            refusal, credentials: BY_HAND,
            whileHeld: pauseAndResume(['bob'], (out) => /re-synced[^]*re-synced|resume barrier failed/.test(out)),
        });
        assert.match(r.output, /resume barrier failed/);
        assert.deepEqual([r.provisions.filter((a) => a.member_name === 'bob').length, r.fetches('bob')], [0, 2 + 1]);
    });
}

test('a member without any recorded sign-in is not renewed', { timeout: 60_000 }, async () => {
    const r = await launch('no-record', { expired: ['bob'], credentials: [] });
    assert.equal(r.end, 1, r.output);
    assert.deepEqual([r.provisions.length, r.fetches('bob')], [0, 1]);
    assert.match(r.output, /member 'bob': fetch of 'main' from origin failed authentication/);
});

// FALSIFICATION: with onAuthFailure handed to runGitStep in member-align.mjs
// (which also heals an unexplained failure) the github case sees a renewal;
// the other two also need the `why` check in createAppSignInRenewal removed.
for (const [provider, origin] of [['github', GITHUB], ['bitbucket', BITBUCKET], ['azure-devops', AZURE]]) {
    test(`launch: an unexplained fetch failure renews nothing (${provider})`, { timeout: 60_000 }, async () => {
        const credentials = [credential({ label: provider, provider, scopeUrl: new URL(origin).origin })];
        const r = await launch(`unexplained-${provider}`, { expired: ['bob'], refusal: UNEXPLAINED, origin, provider, credentials });
        assert.equal(r.end, 1, r.output);
        assert.deepEqual([r.provisions.length, r.fetches('bob')], [0, 1]);
        assert.match(r.output, /member 'bob': fetch of 'main' from origin failed \(.*run the same fetch on the member/);
    });
}

test('whyNotAppSignIn: only a sign-in that is certain to be the App\'s', () => {
    const why = (credentials, origin = GITHUB) => whyNotAppSignIn(origin, { vcsCredentials: credentials });
    assert.equal(why([credential()]), null);
    assert.equal(why([credential(), credential({ label: 'orgb', scopeUrl: 'https://github.com/orgb' })]), null);
    assert.equal(why([credential(), credential({ label: 'ado', provider: 'azure-devops', expiresAt: null })]), null);
    for (const origin of ['', 'git@github.com:acme/widgets.git', 'https://x:tok@github.com/acme/widgets.git', 'https://tok@github.com/acme/widgets.git', BITBUCKET, AZURE]) {
        assert.ok(why([credential()], origin), origin);
    }
    for (const credentials of [
        undefined, [], BY_HAND,
        [credential(), credential({ label: 'mine', expiresAt: null })],
        [credential({ expiresAt: 'soon' })], [credential({ memberScoped: false })],
        [credential({ label: 'orgb' })], [credential({ scopeUrl: null })], [credential({ scopeUrl: 'https://github.com/orgb' })],
        [credential({ provider: 'bitbucket' })],
    ]) assert.ok(why(credentials), JSON.stringify(credentials));
    assert.ok(whyNotAppSignIn(GITHUB, null));
});
