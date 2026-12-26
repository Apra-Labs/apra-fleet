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

function fakeServer({ provision = 'no-app', credentials = [PAT], create = [201, { number: 42, html_url: PR_URL }], exec, detail } = {}) {
    const staged = createStagedFileRecorder();
    const s = { provision: [], exec: [], creates: 0, details: 0, logs: [], commands: [] };
    s.log = (m) => s.logs.push(String(m));
    s.callTool = async (name, args) => {
        if (name === 'member_detail') {
            if (detail) return { content: [{ text: detail(++s.details) }] };
            return { content: [{ text: JSON.stringify({ id: 'm1', vcsProvider: 'github', os: 'linux', shell: '', folder: TEST_MEMBER_FOLDER, type: 'remote', vcsCredentials: credentials }) }] };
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
            if (exec) return { content: [{ text: '[FAIL] exec' }], structuredContent: { ...used, ...exec } };
            const isCreate = /-X POST/.test(args.command) && /\/pulls\b/.test(args.command);
            if (isCreate) s.creates++;
            const [status, body] = isCreate ? create : [200, []];
            return { content: [{ text: '' }], structuredContent: { ok: true, reason: 'ok', exitCode: 0, stdout: `${JSON.stringify(body)}\n${status}`, stderr: '', ...used } };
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

const raise = (s) => raiseVcsPrForMember({
    fleetApi: new ApraFleet({ callTool: s.callTool }), command: s.command, member: 'dev1', base: 'main', head: 'feat/x',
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
    test('Publish PR opens the pull request with that credential, chosen by URL', async () => {
        const s = fakeServer();
        const { result } = await publish(s);
        assert.equal(result.prSkipped, undefined, s.text());
        assert.equal(s.creates, 1);
        assert.equal(s.exec[0].url, REMOTE);
        assert.equal(s.logs.filter((l) => /using the credential already deployed/.test(l)).length, 1, s.text());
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
        assert.match(s.text(), /label 'work'/);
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
        assert.match(s.text(), /label 'github'.*renew it/);
        assert.doesNotMatch(s.text(), /credentials re-provisioned/);
    });

    for (const [status, message] of [[403, 'Resource not accessible by personal access token'], [404, 'Not Found']]) {
        test(`HTTP ${status} on create: the PR is skipped and the message names the missing permission`, async () => {
            const s = fakeServer({ create: [status, { message }] });
            const { result, closes } = await publish(s);
            assert.equal(result.prSkipped && result.prSkipped.reason, 'auth-failure', s.text());
            assert.match(s.text(), /needs permission for pull requests on that repository/);
            assert.equal(s.creates, 1, 'the same credential is not sent twice');
            assert.deepEqual(closes, []);
        });
    }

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
