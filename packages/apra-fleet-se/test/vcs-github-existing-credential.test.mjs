import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { ApraFleet } from '@apralabs/apra-fleet-client';
import { runPublishPrPhase } from '../fleet-sprint/phases/publish-pr.mjs';
import { finalizeAbort } from '../fleet-sprint/runner.js';
import { runGitStep } from '../fleet-sprint/git-topology.mjs';
import { createCiGateContextResolver } from '../fleet-sprint/ci-gate.mjs';
import { SprintPlanRejectedError } from '../fleet-sprint/errors.mjs';
import { raiseVcsPrForMember, createVcsAuthPreflightCallback, createVcsAuthSelfHealCallback } from '../fleet-sprint/vcs-auth.mjs';
import { createStagedFileRecorder, TEST_MEMBER_FOLDER } from './helpers/vcs-payload-test.mjs';

// =============================================================================
// A fleet server with NO GitHub App configured, and a member that already has
// a GitHub credential (a deployed personal access token): the sprint uses that
// credential. Everything runs through the real engine functions against a fake
// server that answers the same shapes the fleet tools do.
//
// ASCII only.
// =============================================================================

const REMOTE = 'https://github.com/acme/widgets.git';
const PR_URL = 'https://github.com/acme/widgets/pull/42';
const NO_APP = 'GitHub App not configured. Run setup_git_app first.';
const PAT = { label: 'github', provider: 'github', scopeUrl: 'https://github.com', expiresAt: null, memberScoped: true };

const PROVISION_ANSWERS = {
    'no-app': { ok: false, reason: 'app_not_configured', message: NO_APP },
    // A server that predates the distinct reason: same text, generic reason.
    'no-app-old-server': { ok: false, reason: 'deploy_failed', message: NO_APP },
    'mint-fails': { ok: false, reason: 'deploy_failed', message: 'Token mint failed: 422' },
    app: { ok: true, reason: 'ok', expiresAt: '2099-01-01T00:00:00.000Z', metadata: { repos: 'acme/widgets' } },
};

function fakeServer({ provision = 'no-app', credentials = [PAT], create = [201, { number: 42, html_url: PR_URL }], exec, detail, failAfterCreate, os = 'linux', openPrs = [] } = {}) {
    const staged = createStagedFileRecorder();
    const s = { provision: [], exec: [], creates: 0, updates: [], details: 0, logs: [], commands: [] };
    s.log = (m) => s.logs.push(String(m));
    s.callTool = async (name, args) => {
        if (name === 'member_detail') {
            if (detail) return { content: [{ text: detail(++s.details) }] };
            return { content: [{ text: JSON.stringify({ id: 'm1', vcsProvider: 'github', os, shell: '', folder: os === 'windows' ? 'C:\\work\\repo' : TEST_MEMBER_FOLDER, type: 'remote', vcsCredentials: credentials }) }] };
        }
        if (name === 'provision_vcs_auth') {
            s.provision.push(args);
            const a = PROVISION_ANSWERS[provision];
            return { content: [{ text: a.ok ? '[OK] deployed' : `[FAIL] ${a.message}` }], structuredContent: a };
        }
        if (name === 'send_files') return staged.record(args);
        if (name === 'credential_store_list') return { content: [{ text: '[]' }] };
        if (name === 'vcs_credential_exec') {
            s.exec.push(args);
            const used = { credentialLabel: credentials[0]?.label ?? null, credentialResolvedBy: 'url', credentialScopeUrl: credentials[0]?.scopeUrl ?? null };
            if (exec === 'throw' || (failAfterCreate && s.creates)) throw new Error('server went away');
            if (exec) return { content: [{ text: '[FAIL] exec' }], structuredContent: { ...used, ...exec } };
            const isCreate = /-X POST/.test(args.command) && /\/pulls\b/.test(args.command);
            if (isCreate) s.creates++;
            const isUpdate = /-X PATCH/.test(args.command);
            if (isUpdate) s.updates.push(args.command);
            const [status, body, headers = {}] = isCreate ? create : [200, isUpdate ? openPrs[0] : openPrs];
            const head = / -D -/.test(args.command) ? `HTTP/2 ${status} \r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n` : '';
            return { content: [{ text: '' }], structuredContent: { ok: true, reason: 'ok', exitCode: 0, stdout: `${head}${JSON.stringify(body)}\n${status}`, stderr: '', ...used } };
        }
        throw new Error(`unexpected tool ${name}`);
    };
    s.command = async (cmd, opts = {}) => {
        s.commands.push(cmd);
        const out = (output) => (opts.failSoft ? { ok: true, output, error: null } : output);
        if (/^git remote get-url origin\b/.test(cmd)) return out(REMOTE);
        if (/^git rev-list --count\b/.test(cmd)) return out('2');
        return out('');
    };
    s.text = () => s.logs.join('\n');
    return s;
}

const raise = (s, member = 'dev1') => raiseVcsPrForMember({
    fleetApi: new ApraFleet({ callTool: s.callTool }), command: s.command, member, base: 'main', head: 'feat/x',
    title: 'T', body: 'B', log: s.log, logPrefix: '[Publish PR]', remoteUrlOverride: REMOTE,
});

async function publish(s) {
    const result = await runPublishPrPhase({
        phase: () => {}, log: s.log, command: s.command,
        args: { callTool: s.callTool, run_id: 'run-1' },
        validated: { branch: 'feat/x', baseBranch: 'main', goal: 'Ship X', runId: 'run-1' },
        targetIssues: ['BD-1'], backlogMember: 'dev1', finalCycleLabel: '1',
        gitSync: { pushGitAfter: async () => {}, syncBeadsAfter: async () => {} },
        getMemberForRole: () => 'dev1',
        finalVerdictResult: { verdict: 'PASS', notes: 'ok' },
    });
    return { result, closes: s.commands.filter((c) => /^bd close/.test(c)) };
}

const abort = (s) => finalizeAbort({
    error: new SprintPlanRejectedError('plan rejected', { notes: null }), branch: 'feat/x', baseBranch: 'main',
    member: 'dev1', command: s.command, log: s.log, callTool: s.callTool, runId: 'run-abort',
});

describe('no GitHub App on the server, the member has a GitHub credential', () => {
    test('a credential that waits for its removal does not count', async () => {
        const s = fakeServer({ credentials: [{ ...PAT, removalPending: { reason: 'withdrawn', since: '2026-01-01T00:00:00.000Z' } }] });
        const { result } = await publish(s);
        assert.equal(result.prSkipped?.reason, 'auth-failure', s.text());
        assert.equal(s.creates, 0);
        assert.doesNotMatch(s.text(), /going on with the credential recorded/);
    });

    test('Publish PR opens the pull request with that credential, chosen by URL', async () => {
        const s = fakeServer();
        const { result } = await publish(s);
        assert.equal(result.prSkipped, undefined, s.text());
        assert.equal(s.creates, 1);
        assert.equal(s.exec[0].url, REMOTE);
        assert.equal(s.logs.filter((l) => /going on with the credential recorded/.test(l)).length, 1, s.text());
        assert.match(s.text(), new RegExp(PR_URL));
    });

    test('the abort path opens its pull request too', async () => {
        const s = fakeServer();
        const r = await abort(s);
        assert.equal(r.reason, 'aborted-pr-created', s.text());
        assert.equal(r.prUrl, PR_URL);
    });

    test('a credential under another label works', async () => {
        const s = fakeServer({ credentials: [{ ...PAT, label: 'work', scopeUrl: 'https://github.com/acme' }] });
        const r = await raise(s);
        assert.equal(r.ok, true, s.text());
        assert.match(s.text(), /label 'work', scope https:\/\/github\.com\/acme\)/);
    });

    test('the CI gate gets its repo and transport', async () => {
        const s = fakeServer();
        const ctx = await createCiGateContextResolver({
            fleetApi: new ApraFleet({ callTool: s.callTool }), command: s.command, backlogMember: 'dev1', gitMember: 'dev1', log: s.log,
        })();
        assert.equal(ctx.error, undefined);
        assert.equal(ctx.repo, 'acme/widgets');
        assert.equal(typeof ctx.transport, 'function');
    });

    test('the preflight asks once, then keeps the credential, and never reports a provision that did not happen', async () => {
        const s = fakeServer();
        const preflight = createVcsAuthPreflightCallback({ callTool: s.callTool, command: s.command, log: s.log });
        await preflight('dev1');
        await preflight('dev1');
        assert.equal(s.provision.length, 1, s.text());
        assert.doesNotMatch(s.text(), /provision_vcs_auth (succeeded|failed)/);
    });

    test('a failed push is not healed by the credential that just failed: no retry, and the log names it', async () => {
        const s = fakeServer();
        let pushes = 0;
        const command = async (cmd, opts) => {
            if (!/^git push/.test(cmd)) return s.command(cmd, opts);
            pushes++;
            return { ok: false, output: '', error: "fatal: Authentication failed for 'https://github.com/acme/widgets.git/'" };
        };
        const r = await runGitStep({
            command, log: s.log, member: 'dev1', label: 'G-push', cmd: 'git push origin feat/x',
            onAuthFailure: createVcsAuthSelfHealCallback({ callTool: s.callTool, command, log: s.log }),
        });
        assert.equal(r.ok, false);
        assert.equal(pushes, 1);
        assert.match(s.text(), /label 'github', scope https:\/\/github\.com\).*renew it, or deploy one whose scope covers the repository/);
        assert.doesNotMatch(s.text(), /credentials re-provisioned/);
    });

    const SCOPES = { 'x-oauth-scopes': 'read:org', 'x-accepted-oauth-scopes': 'repo' };
    const REFUSALS = [
        ['a token GitHub does not accept (401)', 401, { message: 'Bad credentials' }, {}, /HTTP 401: Bad credentials/, 'auth-failure'],
        ['missing permission (fine-grained)', 403, { message: 'Resource not accessible by personal access token' }, {}, /needs permission for pull requests on that repository/, 'auth-failure'],
        ['missing permission (classic, by scope headers)', 403, { message: 'x' }, SCOPES, /needs permission for pull requests on that repository/, 'auth-failure'],
        ['single sign-on, by header', 403, { message: 'x' }, { 'X-GitHub-SSO': 'required; url=https://github.com/orgs/acme/sso?authorization_request=SECRETLINK' }, /authorize the existing token/, 'auth-failure'],
        ['primary rate limit, by header', 403, { message: 'x' }, { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': '4102444800' }, /hourly API rate limit.*2100-01-01/, 'create-failed'],
        ['secondary rate limit, by header', 403, { message: 'x' }, { 'Retry-After': '60' }, /secondary rate limit.*Retry after 60 seconds/, 'create-failed'],
        ['rate limit by status', 429, { message: 'x' }, {}, /secondary rate limit/, 'create-failed'],
        ['unclear 403', 403, { message: 'Forbidden' }, {}, /possible causes: .*no permission.*single sign-on.*IP addresses.*archived/, 'auth-failure'],
        ['bare 404', 404, { message: 'Not Found' }, {}, /possible causes: .*cannot see the repository.*origin address/, 'auth-failure'],
    ];
    for (const [name, status, body, headers, text, reason] of REFUSALS) {
        test(`${name}: the PR is skipped and the log gives the fix that fits`, async () => {
            const s = fakeServer({ create: [status, body, headers] });
            const { result, closes } = await publish(s);
            assert.equal(result.prSkipped && result.prSkipped.reason, reason, s.text());
            assert.match(s.text(), text);
            assert.doesNotMatch(s.text(), /SECRETLINK|provision_vcs_auth\(/i);
            if (status !== 401) assert.doesNotMatch(s.text(), /deploy a personal access token/i);
            if (!/permission/.test(name) && !/possible causes/.test(text.source)) assert.doesNotMatch(s.text(), /permission for pull requests/);
            assert.equal(s.creates, 1, 'the same credential is not sent twice');
            assert.deepEqual(closes, []);
        });
    }

    const FAILURES = {
        'a renamed repository (307)': [{ create: [307, { message: 'Moved Permanently' }] }, /HTTP 307.*renamed or moved/],
        'a 502': [{ create: [502, { message: 'Bad Gateway' }] }, /HTTP 502: Bad Gateway/],
        'a 422': [{ create: [422, { message: 'Validation Failed: base invalid' }] }, /HTTP 422: Validation Failed: base invalid/],
        'a curl error': [{ exec: { ok: true, reason: 'ok', exitCode: 6, stdout: '', stderr: 'curl: (6) Could not resolve host' } }, /curl: \(6\)/],
        'a credential read that broke off': [{ exec: { ok: false, reason: 'credential_read_failed', stdout: '', stderr: '' } }, /transient read failure/],
        'an unsupported member (thrown)': [{ exec: { ok: false, reason: 'unsupported_member_os', stdout: '', stderr: '' } }, /unsupported_member_os/],
        'a tool call that throws': [{ exec: 'throw' }, /server went away/],
        'a 200 that is no pull request': [{ create: [200, { hello: 1 }] }, /200/],
    };
    for (const [name, [opts, cause]] of Object.entries(FAILURES)) {
        test(`${name}: a skipped pull request with its cause, in publish and in abort`, async () => {
            const s = fakeServer(opts);
            const { result, closes } = await publish(s);
            assert.equal(result.pushed, true);
            assert.ok(result.prSkipped, s.text());
            assert.match(s.logs.find((l) => l.startsWith('[Publish PR Skipped]')), cause);
            if (result.prSkipped.reason !== 'auth-failure') assert.match(result.prSkipped.message, /^PR not opened, or not confirmed/);
            assert.deepEqual(closes, []);
            const a = fakeServer(opts);
            const r = await abort(a);
            assert.equal(r.pushed, true);
            assert.equal(r.commitCount, 2);
            assert.equal(r.prUrl, null);
            assert.match(a.text(), cause);
            if (r.reason !== 'pr-auth-failed') assert.match(a.text(), /was not opened, or not confirmed/);
        });
    }

    test('an abort refused on that credential does not claim a retry', async () => {
        const s = fakeServer({ create: [401, { message: 'Bad credentials' }] });
        const r = await abort(s);
        assert.equal(r.reason, 'pr-auth-failed', s.text());
        assert.equal(s.creates, 1);
        assert.doesNotMatch(s.text(), /self-heal retry/);
    });

    test('a relaunch updates the pull request that is already open', async () => {
        const s = fakeServer({
            create: [422, { message: 'Validation Failed', errors: [{ message: 'A pull request already exists for acme:feat/x.' }] }],
            openPrs: [{ number: 42, title: 'T', body: 'old', html_url: PR_URL }],
        });
        const { result } = await publish(s);
        assert.equal(result.prSkipped, undefined, s.text());
        assert.equal(s.creates, 1);
        assert.equal(s.updates.length, 1);
        assert.match(s.updates[0], /\/pulls\/42 -D -$/);
        assert.match(s.text(), /already exists -- updated its fleet block/);
    });

    test('an expired credential beside a valid one: the preflight goes on with the valid one', async () => {
        const s = fakeServer({ credentials: [{ ...PAT, label: 'old', expiresAt: '2020-01-01T00:00:00.000Z' }, { ...PAT, expiresAt: '2099-01-01T00:00:00.000Z' }] });
        const preflight = createVcsAuthPreflightCallback({ callTool: s.callTool, command: s.command, log: s.log });
        await preflight('dev1');
        await preflight('dev1');
        assert.equal(s.provision.length, 1, 'the expired one does not make the member stale');
        assert.match(s.text(), /going on with the credential recorded on member 'dev1' \(label 'github'/);
        assert.doesNotMatch(s.text(), /label 'old'/);
    });

    test('an expired credential from a live secret counts: the server renews it at the next dispatch', async () => {
        const s = fakeServer({ credentials: [{ ...PAT, liveSecret: 'MY_PAT', expiresAt: '2020-01-01T00:00:00.000Z' }] });
        const preflight = createVcsAuthPreflightCallback({ callTool: s.callTool, command: s.command, log: s.log });
        await preflight('dev1');
        await preflight('dev1');
        assert.equal(s.provision.length, 1, 'its past expiry does not make the member stale');
        assert.match(s.text(), /going on with the credential recorded on member 'dev1' \(label 'github'/);
    });

    test('a Windows member: the headers are asked for in the PowerShell form and tell the cause', async () => {
        const s = fakeServer({ os: 'windows', create: [403, { message: 'x' }, { 'X-RateLimit-Remaining': '0' }] });
        const r = await raise(s, 'win1'); // the OS is cached per member name
        assert.ok(s.exec.length, s.text());
        const create = s.exec.find((e) => /-X POST/.test(e.command)).command;
        assert.match(create, /^curl\.exe /);
        assert.match(create, /--data-binary '@C:\\work\\repo/);
        assert.match(create, /\/repos\/acme\/widgets\/pulls -D -$/);
        assert.equal(r.skipPr, true);
        assert.match(r.error, /hourly API rate limit/);
    });

    test('a call that throws after the pull request was opened does not hide it', async () => {
        const s = fakeServer({ failAfterCreate: true });
        const r = await raiseVcsPrForMember({
            fleetApi: new ApraFleet({ callTool: s.callTool }), command: s.command, member: 'dev1', base: 'main', head: 'feat/x', title: 'T',
            body: () => ({ body: 'B', comments: ['more'], failedBody: 'F' }), log: s.log, logPrefix: '[Publish PR]', remoteUrlOverride: REMOTE,
        });
        assert.equal(r.ok, true, s.text());
        assert.equal(r.prUrl, PR_URL);
        assert.equal(r.overflow.ok, false);
    });

    test('with an App the same failures still throw, and the command asks for no headers', async () => {
        for (const opts of [{ create: [502, { message: 'Bad Gateway' }] }, { exec: 'throw' }]) {
            const s = fakeServer({ provision: 'app', ...opts });
            await assert.rejects(publish(s));
            await assert.rejects(abort(fakeServer({ provision: 'app', ...opts })));
            assert.ok(s.exec.every((e) => !/ -D -/.test(e.command)));
        }
    });

    test('a recorded credential whose helper is gone skips the PR and leaves the targets open', async () => {
        const s = fakeServer({ exec: { ok: false, reason: 'credential_read_failed', exitCode: 1, stdout: '', stderr: '' } });
        const { result, closes } = await publish(s);
        assert.equal(result.prSkipped && result.prSkipped.reason, 'auth-failure', s.text());
        assert.deepEqual(closes, []);
        assert.match(s.text(), /setup_git_app/);
    });
});

describe('no usable credential, or another failure: no fall back', () => {
    const cases = {
        'no credential at all': { credentials: [] },
        'only a credential of another provider': { credentials: [{ ...PAT, label: 'bitbucket', provider: 'bitbucket' }] },
        'only an expired credential': { credentials: [{ ...PAT, expiresAt: '2020-01-01T00:00:00.000Z' }] },
        'the credential lookup answers no record': { detail: (n) => (n === 1 ? JSON.stringify({ vcsProvider: 'github' }) : 'unavailable') },
    };
    for (const [name, opts] of Object.entries(cases)) {
        test(`${name}: PR skipped, both fixes named`, async () => {
            const s = fakeServer(opts);
            const r = await raise(s);
            assert.equal(r.ok, false);
            assert.equal(r.authFailure, true);
            assert.equal(s.exec.length, 0);
            assert.match(r.error, /setup_git_app/);
            assert.match(r.error, /provision_vcs_auth.*personal access token/);
        });
    }

    for (const provision of ['mint-fails', 'no-app-old-server']) {
        test(`${provision}: the deployed credential is not used in its place`, async () => {
            const s = fakeServer({ provision });
            const r = await raise(s);
            assert.equal(r.ok, false);
            assert.equal(r.authFailure, true);
            assert.equal(s.exec.length, 0);
            assert.ok(r.error.endsWith(PROVISION_ANSWERS[provision].message), r.error);
        });
    }

    test('with a GitHub App a 403 still re-provisions and retries once, and a bare 404 stays a plain failure', async () => {
        const s = fakeServer({ provision: 'app', create: [403, { message: 'Resource not accessible by integration' }] });
        const r = await raise(s);
        assert.equal(r.authFailure, true);
        assert.equal(s.creates, 2);
        assert.equal(s.provision.length, 2);
        assert.doesNotMatch(r.error, /needs permission for pull requests/);
        const s404 = fakeServer({ provision: 'app', create: [404, { message: 'Not Found' }] });
        const r404 = await raise(s404);
        assert.equal(r404.authFailure, false);
        assert.equal(s404.creates, 1);
    });
});

test('a failed dolt step is not healed by the existing credential either', async () => {
    const s = fakeServer();
    const heal = createVcsAuthSelfHealCallback({ callTool: s.callTool, command: s.command, log: s.log });
    await assert.rejects(heal({ member: 'dev1', label: 'D-push', error: 'could not read Username', source: 'dolt', failureKind: 'auth' }), /nothing was re-provisioned/);
});
