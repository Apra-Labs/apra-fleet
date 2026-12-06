import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { createVcsAuthPreflightCallback, VCS_CREDENTIAL_PROBE_FAILED, raiseVcsPrForMember } from '../fleet-sprint/vcs-auth.mjs';
import { createCiGateContextResolver } from '../fleet-sprint/ci-gate.mjs';
import { describeCredentialUse, credentialFixSuffix, credentialUrlForLog } from '../fleet-sprint/vcs-credential-use.mjs';
import { createStagedFileRecorder } from './helpers/vcs-payload-test.mjs';

// =============================================================================
// Direct-token calls select the member credential by the URL they act on.
//
// A member can hold several credentials per provider (a provider-named one on
// the bare host next to an org-scoped one; two orgs on one host). Git uses the
// one whose scope matches the remote most specifically; the sprint's Publish
// PR, VCS preflight probe and CI gate now pass that URL to vcs_credential_exec
// so the server resolves the SAME credential, and they log which one it used
// (label, scope, member-scoped, expiry -- never the token). The fleet server
// is stubbed here: it answers with the credential it "resolved", which is
// what the real server reports in structuredContent. Hosts and orgs are
// placeholders. ASCII only.
// =============================================================================

const ADO_REMOTE = 'https://orga@dev.azure.com/orga/proj/_git/repo';
const ADO_URL = 'https://dev.azure.com/orga/proj/_git/repo';
const GH_REMOTE = 'https://github.com/contoso/widgets.git';

const ORGA = {
    credentialLabel: 'orga', credentialScopeUrl: 'https://dev.azure.com/orga', credentialProvider: 'azure-devops',
    credentialMemberScoped: true, credentialExpiresAt: '2099-01-01T00:00:00.000Z', credentialResolvedBy: 'url',
    requestedUrl: ADO_URL,
    credentialFix: 'provision_vcs_auth(member_name="ado-local", provider="azure-devops", label="orga", scope_url="https://dev.azure.com/orga", ...)',
};
const GH_EXPIRED = {
    credentialLabel: 'gh-contoso', credentialScopeUrl: 'https://github.com/contoso', credentialProvider: 'github',
    credentialMemberScoped: true, credentialExpiresAt: '2020-01-01T00:00:00.000Z', credentialResolvedBy: 'url',
    requestedUrl: 'https://github.com/contoso/widgets.git',
    credentialFix: 'provision_vcs_auth(member_name="gh-m", provider="github", label="gh-contoso", scope_url="https://github.com/contoso", ...)',
};

const rest = (status, body, extra = {}) => ({
    content: [{ text: '[OK]' }],
    structuredContent: { ok: true, reason: 'ok', exitCode: 0, stderr: '', stdout: `${typeof body === 'string' ? body : JSON.stringify(body)}\n${status}`, ...extra },
});

describe('vcs-credential-use helpers', () => {
    test('describeCredentialUse names label, scope, member-scoped and expiry; flags an expired token', () => {
        assert.equal(describeCredentialUse(ORGA), "label 'orga' (scope https://dev.azure.com/orga, member-scoped, expires 2099-01-01T00:00:00.000Z)");
        assert.equal(describeCredentialUse(GH_EXPIRED), "label 'gh-contoso' (scope https://github.com/contoso, member-scoped, EXPIRED 2020-01-01T00:00:00.000Z)");
        assert.equal(describeCredentialUse({ credentialLabel: 'x', credentialScopeUrl: 'https://bitbucket.org', credentialMemberScoped: false }),
            "label 'x' (scope https://bitbucket.org, machine-wide legacy helper, no recorded expiry)");
    });
    test('an older server reporting no credential fields degrades to the fallback label', () => {
        assert.equal(describeCredentialUse({ ok: true }, 'bitbucket'), "label 'bitbucket'");
        assert.equal(describeCredentialUse(null, null), 'the unlabelled credential');
    });
    test('credentialFixSuffix and credentialUrlForLog never echo userinfo', () => {
        assert.equal(credentialFixSuffix(ORGA), ` Fix: ${ORGA.credentialFix}`);
        assert.equal(credentialFixSuffix({}), '');
        assert.equal(credentialUrlForLog(null, 'https://user:fake-secret@github.com/o/r.git'), 'https://github.com/o/r.git');
        assert.equal(credentialUrlForLog(null, 'https://user:fake/secret@github.com/o/r.git'), 'https://github.com/o/r.git');
        assert.equal(credentialUrlForLog(ORGA, ADO_REMOTE), ADO_URL);
    });
});

describe('Publish PR (raiseVcsPrForMember) selects the credential by the PR repository URL', () => {
    function fleet(execImpl) {
        const execCalls = [];
        const provisionCalls = [];
        return {
            execCalls, provisionCalls,
            async memberDetail() { return { content: [{ text: JSON.stringify({ folder: '/work/repo', vcsProvider: 'github', os: 'linux', shell: '' }) }] }; },
            async provisionVcsAuth(args) { provisionCalls.push(args); return { content: [{ text: 'ok' }], structuredContent: { ok: true, expiresAt: null } }; },
            async credentialStoreList() { return { content: [{ text: '[]' }] }; },
            sendFiles: createStagedFileRecorder().record,
            async vcsCredentialExec(args) { execCalls.push(args); return execImpl(args, execCalls.length); },
        };
    }
    const command = async (cmd) => (cmd === 'git remote get-url origin' ? { ok: true, output: GH_REMOTE, error: null } : { ok: true, output: '', error: null });

    test('success: the origin URL (no label) is sent and the log names the credential used', async () => {
        const api = fleet(() => rest(201, { number: 7, html_url: 'https://github.com/contoso/widgets/pull/7' }, { ...GH_EXPIRED, credentialExpiresAt: '2099-01-01T00:00:00.000Z' }));
        const logs = [];
        const res = await raiseVcsPrForMember({ fleetApi: api, command, member: 'gh-m', base: 'main', head: 'feat/x', title: 't', body: 'b', logPrefix: '[Publish PR]', log: (m) => logs.push(m) });
        assert.equal(res.ok, true);
        assert.equal(api.execCalls[0].url, GH_REMOTE);
        assert.equal(api.execCalls[0].label, undefined);
        const used = logs.filter((l) => l.includes('uses VCS credential'));
        assert.equal(used.length, 1, logs.join('\n'));
        assert.match(used[0], /label 'gh-contoso' \(scope https:\/\/github\.com\/contoso, member-scoped, expires 2099/);
        assert.match(used[0], /for https:\/\/github\.com\/contoso\/widgets\.git/);
    });

    test('remoteUrlOverride (the sprint origin) wins over the member\'s own origin', async () => {
        const api = fleet(() => rest(201, { number: 8, html_url: 'https://github.com/fabrikam/app/pull/8' }));
        await raiseVcsPrForMember({ fleetApi: api, command, member: 'gh-m', base: 'main', head: 'feat/x', title: 't', body: 'b', logPrefix: 'p', remoteUrlOverride: 'https://github.com/fabrikam/app.git' });
        assert.equal(api.execCalls[0].url, 'https://github.com/fabrikam/app.git');
    });

    test('a persistent 401 names the credential used (label, scope, expiry) and the provision_vcs_auth fix', async () => {
        const api = fleet(() => rest(401, { message: 'Bad credentials' }, GH_EXPIRED));
        const res = await raiseVcsPrForMember({ fleetApi: api, command, member: 'gh-m', base: 'main', head: 'feat/x', title: 't', body: 'b', logPrefix: 'p' });
        assert.equal(res.ok, false);
        assert.equal(res.authFailure, true);
        assert.match(res.error, /HTTP 401/);
        assert.match(res.error, /\[credential used: label 'gh-contoso' \(scope https:\/\/github\.com\/contoso, member-scoped, EXPIRED 2020-01-01T00:00:00\.000Z\)\]/);
        assert.match(res.error, /Fix: provision_vcs_auth\(member_name="gh-m", provider="github", label="gh-contoso"/);
        // The URL resolves to 'gh-contoso', not the provider-named 'github' the
        // self-heal re-provisions: no pointless re-provision and retry.
        assert.match(res.error, /re-provisioning 'github' would not change it/);
        assert.equal(api.provisionCalls.length, 1, 'only the initial provision; no self-heal');
        assert.equal(api.execCalls.length, 1, 'no retry with the same credential');
    });

    test('an older server that ignores url (no credentialResolvedBy): retried once with the provider-named label', async () => {
        const api = fleet((args) => (args.url
            ? { content: [{ text: '[FAIL] read' }], structuredContent: { ok: false, reason: 'credential_read_failed', exitCode: 1, stdout: '', stderr: '' } }
            : rest(201, { number: 9, html_url: 'https://github.com/contoso/widgets/pull/9' })));
        const res = await raiseVcsPrForMember({ fleetApi: api, command, member: 'gh-m', base: 'main', head: 'feat/x', title: 't', body: 'b', logPrefix: 'p' });
        assert.equal(res.ok, true);
        assert.equal(api.execCalls.length, 2);
        assert.equal(api.execCalls[0].url, GH_REMOTE);
        assert.deepEqual([api.execCalls[1].url, api.execCalls[1].label], [undefined, 'github']);
    });

    test('a new server that resolved by url and failed the read is NOT retried with a label', async () => {
        const api = fleet(() => ({ content: [{ text: '[FAIL] read' }], structuredContent: { ok: false, reason: 'credential_read_failed', exitCode: 1, stdout: '', stderr: '', ...GH_EXPIRED } }));
        await raiseVcsPrForMember({ fleetApi: api, command, member: 'gh-m', base: 'main', head: 'feat/x', title: 't', body: 'b', logPrefix: 'p' }).catch(() => {});
        assert.ok(api.execCalls.length >= 1);
        assert.ok(api.execCalls.every((c) => c.label === undefined), JSON.stringify(api.execCalls));
    });

    test('an older server that read an unlabelled helper and got a 401: the self-heal retry sends the label', async () => {
        // No credentialResolvedBy: the server ignored url. Once seen, every
        // later call through this client sends the provider-named label.
        const api = fleet((args, n) => (n === 1
            ? rest(401, { message: 'Bad credentials' })
            : rest(201, { number: 11, html_url: 'https://github.com/contoso/widgets/pull/11' })));
        const res = await raiseVcsPrForMember({ fleetApi: api, command, member: 'gh-m', base: 'main', head: 'feat/x', title: 't', body: 'b', logPrefix: 'p' });
        assert.equal(res.ok, true);
        assert.equal(api.execCalls[0].url, GH_REMOTE);
        assert.deepEqual([api.execCalls[1].url, api.execCalls[1].label], [undefined, 'github']);
    });

    test('no credential covers the URL: no PR, authFailure, and the server\'s fix is surfaced', async () => {
        const api = fleet(() => ({
            content: [{ text: '[FAIL] No VCS credential of "gh-m" applies to https://github.com/contoso/widgets.git: ... Fix: provision_vcs_auth(member_name="gh-m", provider="github", label="contoso", scope_url="https://github.com/contoso", ...)' }],
            structuredContent: { ok: false, reason: 'no_matching_credential', exitCode: null, stdout: '', stderr: '', requestedUrl: 'https://github.com/contoso/widgets.git', credentialResolvedBy: 'url' },
        }));
        const res = await raiseVcsPrForMember({ fleetApi: api, command, member: 'gh-m', base: 'main', head: 'feat/x', title: 't', body: 'b', logPrefix: 'p' });
        assert.equal(res.ok, false);
        assert.equal(res.authFailure, true);
        assert.match(res.error, /No VCS credential of member 'gh-m' applies to https:\/\/github\.com\/contoso\/widgets\.git/);
        assert.match(res.error, /provision_vcs_auth\(member_name="gh-m", provider="github", label="contoso"/);
    });
});

describe('VCS preflight probes the credential resolved for the origin URL', () => {
    function harness({ restAnswer, record }) {
        const tools = [];
        const commands = [];
        const callTool = async (name, args) => {
            tools.push({ name, args });
            if (name === 'member_detail') return { content: [{ text: JSON.stringify(record) }] };
            if (name === 'credential_store_list') return { content: [{ text: JSON.stringify([{ name: 'azdevops_pat' }]) }] };
            if (name === 'vcs_credential_exec') return restAnswer;
            return { content: [{ text: '' }] };
        };
        const command = async (cmd) => {
            commands.push(cmd);
            if (cmd === 'git remote get-url origin') return { ok: true, output: ADO_REMOTE, error: null };
            if (cmd === `printf '%s' "$HOME"`) return { ok: true, output: '/home/dev', error: null };
            if (cmd.includes('ls-remote origin HEAD')) return { ok: true, output: 'abc\tHEAD', error: null };
            return { ok: true, output: '', error: null };
        };
        const logs = [];
        const ensure = createVcsAuthPreflightCallback({ callTool, command, log: (m) => logs.push(m) });
        return { ensure, tools, commands, logs };
    }
    const RECORD = {
        id: 'member-id-1', type: 'local', os: 'linux', shell: '', vcsProvider: 'azure-devops',
        vcsCredentials: [
            { label: 'azure-devops', provider: 'azure-devops', scopeUrl: 'https://dev.azure.com', expiresAt: '2020-01-01T00:00:00.000Z', memberScoped: false },
            { label: 'orga', provider: 'azure-devops', scopeUrl: 'https://dev.azure.com/orga', expiresAt: '2099-01-01T00:00:00.000Z', memberScoped: true },
        ],
    };

    test('reported case: the probe passes on the org-scoped credential; git probes that same label; the log names it', async () => {
        const h = harness({ record: RECORD, restAnswer: rest(200, { id: '1', name: 'repo' }, ORGA) });
        await h.ensure('ado-local');
        const exec = h.tools.find((t) => t.name === 'vcs_credential_exec');
        assert.equal(exec.args.url, ADO_REMOTE);
        assert.equal(exec.args.label, undefined);
        const lsRemote = h.commands.find((c) => c.includes('ls-remote origin HEAD'));
        assert.ok(lsRemote && lsRemote.includes('.fleet-git-credential-orga.member-id-1'), h.commands.join('\n'));
        assert.ok(!lsRemote.includes('.fleet-git-credential-azure-devops'), 'the expired provider-named legacy helper git does not use is not probed');
        assert.equal(h.logs.filter((l) => l.includes(VCS_CREDENTIAL_PROBE_FAILED)).length, 0, h.logs.join('\n'));
        assert.ok(h.logs.some((l) => /REST probe uses VCS credential label 'orga' \(scope https:\/\/dev\.azure\.com\/orga, member-scoped/.test(l)), h.logs.join('\n'));
    });

    test('a refused credential: the ERROR names the URL, label, scope, expiry and the provision_vcs_auth fix', async () => {
        const h = harness({ record: RECORD, restAnswer: rest(401, 'TF400813: unauthorized', { ...ORGA, credentialExpiresAt: '2020-06-01T00:00:00.000Z' }) });
        await h.ensure('ado-local');
        const errors = h.logs.filter((l) => l.includes(VCS_CREDENTIAL_PROBE_FAILED));
        assert.equal(errors.length, 1, h.logs.join('\n'));
        assert.match(errors[0], /existing credential label 'orga' \(scope https:\/\/dev\.azure\.com\/orga, member-scoped, EXPIRED 2020-06-01T00:00:00\.000Z\) for https:\/\/dev\.azure\.com\/orga\/proj\/_git\/repo/);
        assert.match(errors[0], /Fix: provision_vcs_auth\(member_name="ado-local", provider="azure-devops", label="orga", scope_url="https:\/\/dev\.azure\.com\/orga"/);
    });

    test('no credential covers the origin: the reason quotes the server text with its fix', async () => {
        const h = harness({
            record: RECORD,
            restAnswer: {
                content: [{ text: '[FAIL] No VCS credential of "ado-local" applies to https://dev.azure.com/orga/proj/_git/repo: none. Fix: provision_vcs_auth(member_name="ado-local", provider="azure-devops", label="orga", scope_url="https://dev.azure.com/orga", ...)' }],
                structuredContent: { ok: false, reason: 'no_matching_credential', requestedUrl: ADO_URL, credentialFix: ORGA.credentialFix },
            },
        });
        await h.ensure('ado-local');
        const errors = h.logs.filter((l) => l.includes(VCS_CREDENTIAL_PROBE_FAILED));
        assert.equal(errors.length, 1, h.logs.join('\n'));
        assert.match(errors[0], /no credential of the member covers its origin https:\/\/dev\.azure\.com\/orga\/proj\/_git\/repo/);
        assert.match(errors[0], /provision_vcs_auth\(member_name="ado-local", provider="azure-devops", label="orga"/);
    });
});

describe('preflight provider follows the origin URL; the registered provider is only a default', () => {
    test('a member registered for bitbucket whose origin is on github.com is not probed as a Bitbucket member', async () => {
        const tools = [];
        const callTool = async (name, args) => {
            tools.push({ name, args });
            if (name === 'member_detail') return { content: [{ text: JSON.stringify({ type: 'local', os: 'linux', shell: '', vcsProvider: 'bitbucket' }) }] };
            return { content: [{ text: '' }], structuredContent: { ok: true, reason: 'ok', expiresAt: null } };
        };
        const logs = [];
        const ensure = createVcsAuthPreflightCallback({
            callTool,
            command: async (cmd) => (cmd === 'git remote get-url origin' ? { ok: true, output: 'https://user:fake-secret@github.com/contoso/widgets.git', error: null } : { ok: true, output: '', error: null }),
            log: (m) => logs.push(m),
        });
        await ensure('gh-origin');
        assert.ok(!tools.some((t) => t.name === 'vcs_credential_exec' && /api\.bitbucket\.org/.test(t.args.command || '')), 'no Bitbucket REST probe');
        assert.ok(!logs.some((l) => /provider 'bitbucket'/.test(l)), logs.join('\n'));
        for (const l of logs) assert.ok(!l.includes('fake-secret'), l);
    });
});

describe('CI gate selects the credential by the origin URL', () => {
    test('the CI request is sent with url (no label) and the credential used is logged', async () => {
        const execCalls = [];
        const logs = [];
        const fleetApi = {
            async memberDetail() { return { content: [{ text: JSON.stringify({ vcsProvider: 'github', os: 'linux', shell: '' }) }] }; },
            async provisionVcsAuth() { return { content: [{ text: 'ok' }], structuredContent: { ok: true, expiresAt: null } }; },
            async vcsCredentialExec(args) { execCalls.push(args); return rest(200, { commit: { sha: 'a'.repeat(40) } }, GH_EXPIRED); },
        };
        const resolve = createCiGateContextResolver({
            fleetApi,
            command: async (cmd) => (cmd === 'git remote get-url origin' ? { ok: true, output: GH_REMOTE } : { ok: true, output: '' }),
            backlogMember: 'gh-m', gitMember: 'gh-m', log: (l) => logs.push(l),
        });
        const ctx = await resolve();
        assert.ok(!ctx.error, ctx.error);
        await ctx.transport({ command: "curl -H 'Authorization: Bearer {{vcs_token_inline}}' x", logSafeCommand: 'curl x' });
        assert.equal(execCalls[0].url, GH_REMOTE);
        assert.equal(execCalls[0].label, undefined);
        assert.ok(logs.some((l) => /using VCS credential label 'gh-contoso' \(scope https:\/\/github\.com\/contoso/.test(l)), logs.join('\n'));
    });
});
