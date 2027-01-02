// The launch fetches on every member of a multi-member sprint before the
// engine renews any git sign-in, and a minted token lives one hour. These
// tests run the REAL sprint process (bin/cli.mjs) against a fake fleet server
// whose members refuse the fetch until their sign-in is renewed.
//
// FALSIFICATION: without `onAuthFailure` in prepareLaunchTopology's call in
// bin/cli.mjs, "an expired sign-in ..." ends with "failed authentication".
import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { whyNotAppSignIn } from '../fleet-sprint/app-sign-in-renewal.mjs';
import { createSignInRetry } from '../fleet-sprint/git-topology.mjs';
import { GITHUB, REFUSED, credential, launchSprint as launch, pauseAndResume, endLaunches, removeLaunchDirs } from './helpers/launch-sprint.mjs';

const DENIED = "fatal: unable to access 'https://github.com/acme/widgets.git/': The requested URL returned error: 403";
const UNEXPLAINED = "fatal: detected dubious ownership in repository at '/w/widgets'";
const AZURE = 'https://dev.azure.com/acme/widgets/_git/widgets';
const BY_HAND = [credential({ expiresAt: null })];
const BITBUCKET = 'https://bitbucket.org/acme/widgets.git';

afterEach(endLaunches);
after(removeLaunchDirs);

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

test('each launch has a lock folder of its own: none is left where the sprints of this machine keep theirs', { timeout: 60_000 }, async () => {
    const prior = process.env.APRA_FLEET_SPRINT_LOCK_DIR;
    const shared = await fsp.mkdtemp(path.join(os.tmpdir(), 'launch-shared-locks-'));
    process.env.APRA_FLEET_SPRINT_LOCK_DIR = shared;
    try {
        const r = await launch('own-locks');
        assert.equal(r.end, 'begun', r.output);
        assert.deepEqual(await fsp.readdir(shared), []);
    } finally {
        if (prior === undefined) delete process.env.APRA_FLEET_SPRINT_LOCK_DIR; else process.env.APRA_FLEET_SPRINT_LOCK_DIR = prior;
        await endLaunches();
        await fsp.rm(shared, { recursive: true, force: true });
    }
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
    // A sign-in that is being removed is no sign-in: git does not use it.
    const leaving = credential({ label: 'mine', expiresAt: null, removalPending: { reason: 'it was withdrawn', since: '2026-01-01T00:00:00Z' } });
    assert.equal(why([credential(), leaving]), null);
    assert.ok(why([leaving]));
    // A live secret gives a person's token an expiry too: it is never the App's.
    assert.match(why([credential({ liveSecret: 'MY_PAT' })]), /live secret that a person set up/);
    assert.match(why([credential(), credential({ label: 'mine', liveSecret: 'MY_PAT' })]), /live secret/);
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

    // The mark of an expired App sign-in the server removed.
    const mark = (over = {}) => ({ provider: 'github', label: 'github', scopeUrl: 'https://github.com', expiredAt: '2026-01-01T00:00:00Z', madeBy: 'github-app', ...over });
    const marked = (expiredAppSignIns, vcsCredentials = [], origin = GITHUB) => whyNotAppSignIn(origin, { vcsCredentials, expiredAppSignIns });
    assert.equal(marked([mark()]), null);
    assert.equal(marked([mark()], [credential({ provider: 'azure-devops', label: 'ado', expiresAt: null })]), null);
    assert.ok(marked([mark()], BY_HAND), 'a token deployed by hand beside the mark');
    assert.ok(marked([mark()], [credential({ label: 'mine', scopeUrl: 'https://github.com/acme', expiresAt: null })]));
    assert.ok(marked([mark()], [], AZURE));
    for (const marks of [undefined, [], 'x', [null], [mark({ madeBy: 'person' })], [mark({ label: 'orgb' })], [mark({ scopeUrl: 'https://github.com/orgb' })], [mark({ provider: 'bitbucket' })]]) {
        assert.ok(marked(marks), JSON.stringify(marks));
    }
});
