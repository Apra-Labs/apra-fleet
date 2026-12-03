import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCreatePrCommand as rawBuildCreatePrCommand, buildFindPrCommand, buildUpdatePrCommand as rawBuildUpdatePrCommand, capabilities, PR_DESCRIPTION_MAX_LENGTH } from '../fleet-sprint/vcs-module.mjs';
import { withPayloadPath, stagedJson, posixDataBinaryArg, WINDOWS_PAYLOAD_PATH } from './helpers/vcs-payload-test.mjs';

// Request bodies travel as a staged member-side file (curl --data-binary
// @<path>); the wrappers supply the fixture payload_path for each call's os.
const buildCreatePrCommand = withPayloadPath(rawBuildCreatePrCommand);
const buildUpdatePrCommand = withPayloadPath(rawBuildUpdatePrCommand);
import { BitbucketVCS } from '../fleet-sprint/vcs-providers/index.mjs';

// =============================================================================
// apra-fleet-qeq1.3 -- Bitbucket create-pull-request builder GOLDEN tests.
// Modelled on test/vcs-azure-devops-builders.test.mjs.
//
// Pins, with no network and no filesystem writes:
//   1. the EXACT curl command produced for create-pull-request, in both
//      quoting dialects (POSIX sh and Windows PowerShell), as literal
//      expected strings;
//   2. that BOTH the token and the username reach `command` ONLY:
//      logSafeCommand carries the fixed redaction marker for both, and no
//      other field of the built object contains either;
//   3. the interpret contract: 2xx success, everything else error -- no
//      already-exists mapping (unconfirmed against a real Bitbucket API
//      response this sprint -- see the epic apra-fleet-qeq1's recorded gap);
//   4. pullRequestResponse.map reads the flat `id` and the NESTED
//      `links.html.href`, and degrades to url:null (never throws) when that
//      nested path is missing;
//   5. capabilitiesForHost is now present (apra-fleet-qeq1.4), so
//      VCSModule.capabilities() reports canOpenPullRequest:true for every
//      bitbucket.org remote.
// =============================================================================

const REPO_REF = Object.freeze({ workspace: 'kumaakh', repo: 'apra-analytics' });
const TOKEN = 'BB-TOKEN-abc123';
const REDACTED = '***REDACTED***';
const API_BASE = 'https://api.bitbucket.org/2.0/repositories/kumaakh/apra-analytics';

// -----------------------------------------------------------------------------
// (1) Exact command goldens.
//
// A title carrying an apostrophe is deliberate: it is the character whose
// escaping DIFFERS between the two shells, same reasoning as the Azure DevOps
// golden tests.
// -----------------------------------------------------------------------------

const PR_PARAMS = Object.freeze({
    provider: 'bitbucket',
    repoRef: REPO_REF,
    base: 'main',
    head: 'fleet-sprint/feat-x',
    title: "Sprint's PR",
    body: 'Body line',
    token: TOKEN,
});

const POSIX_CREATE_PR = "curl -sS -X POST"
    + " -H 'Authorization: Bearer BB-TOKEN-abc123'"
    + " -H 'Content-Type: application/json'"
    + " -H 'Accept: application/json'"
    + ` ${posixDataBinaryArg()}`
    + " -w '\n%{http_code}'"
    + ' -D -'
    + ` ${API_BASE}/pullrequests`;
const CREATE_PR_BODY = { title: "Sprint's PR", source: { branch: { name: 'fleet-sprint/feat-x' } }, destination: { branch: { name: 'main' } }, description: 'Body line' };

// The JSON body is staged in a file on every OS: the Windows command differs
// only in the curl binary and the staged (Windows) path.
const WINDOWS_CREATE_PR = "curl.exe -sS -X POST"
    + " -H 'Authorization: Bearer BB-TOKEN-abc123'"
    + " -H 'Content-Type: application/json'"
    + " -H 'Accept: application/json'"
    + ` --data-binary '@${WINDOWS_PAYLOAD_PATH}'`
    + " -w '\n%{http_code}'"
    + ' -D -'
    + ` ${API_BASE}/pullrequests`;

test('bitbucket create-pull-request: exact POSIX curl command (endpoint, source/destination branch shape, Bearer auth, no -u)', () => {
    const built = buildCreatePrCommand({ ...PR_PARAMS, os: 'linux' });
    assert.equal(built.provider, 'bitbucket');
    assert.equal(built.action, 'create-pull-request');
    assert.equal(built.command, POSIX_CREATE_PR);
    assert.deepEqual(stagedJson(built), CREATE_PR_BODY);
});

test('bitbucket create-pull-request: exact Windows curl.exe command (the body is staged, never inline)', () => {
    const built = buildCreatePrCommand({ ...PR_PARAMS, os: 'windows' });
    assert.equal(built.command, WINDOWS_CREATE_PR);
    assert.deepEqual(stagedJson(built), CREATE_PR_BODY);
});

test('bitbucket create-pull-request: an omitted body emits NO description key at all', () => {
    const { body, ...noBody } = PR_PARAMS;
    assert.equal(body, 'Body line');
    const built = buildCreatePrCommand({ ...noBody, os: 'linux' });
    assert.equal(built.command, POSIX_CREATE_PR);
    const { description, ...withoutDescription } = CREATE_PR_BODY;
    assert.equal(description, 'Body line');
    assert.deepEqual(stagedJson(built), withoutDescription);
});

test('bitbucket create-pull-request: each coordinate is percent-encoded per URL segment (a space in either slug)', () => {
    const built = buildCreatePrCommand({
        ...PR_PARAMS,
        repoRef: { workspace: 'kuma akh', repo: 'apra analytics' },
        os: 'linux',
    });
    assert.ok(
        built.command.endsWith('https://api.bitbucket.org/2.0/repositories/kuma%20akh/apra%20analytics/pullrequests'),
        `unexpected URL: ${built.command}`,
    );
});

test('bitbucket builders: the command keeps the -w trailing-status-line convention', () => {
    const built = buildCreatePrCommand({ ...PR_PARAMS, os: 'linux' });
    assert.ok(built.command.includes("-w '\n%{http_code}'"), `missing the -w status-line flag: ${built.command}`);
});

// -----------------------------------------------------------------------------
// (2) Redaction: BOTH the token and the username are in `command` and
// NOWHERE else.
// -----------------------------------------------------------------------------

test('bitbucket create-pull-request: logSafeCommand carries the redaction marker for both credential halves; no field other than command holds either', () => {
    for (const os of ['linux', 'windows']) {
        const built = buildCreatePrCommand({ ...PR_PARAMS, os });
        assert.ok(built.command.includes(TOKEN), 'the dispatched command must carry the real token');
        assert.ok(!/ -u /.test(built.command), 'no -u flag');
        assert.ok(built.logSafeCommand.includes(REDACTED), `logSafeCommand must carry ${REDACTED}`);
        assert.ok(!built.logSafeCommand.includes(TOKEN), 'logSafeCommand must not contain the token');
        // Everything EXCEPT command, serialized whole: catches either
        // credential half smuggled into any present or future field.
        const withoutCommand = JSON.stringify({ ...built, command: undefined });
        assert.ok(!withoutCommand.includes(TOKEN), `the token leaked into a non-command field: ${withoutCommand}`);
    }
});

test('bitbucket create-pull-request: a missing token is a typed ERROR, never a command built with an empty credential', () => {
    assert.throws(
        () => buildCreatePrCommand({ ...PR_PARAMS, token: '' }),
        (err) => /^ERROR: VCSModule: no token supplied/.test(err.message),
    );
});

test('bitbucket create-pull-request: building without a username succeeds and emits Bearer, never -u', () => {
    for (const os of ['linux', 'windows']) {
        const built = buildCreatePrCommand({ ...PR_PARAMS, os });
        assert.ok(built.command.includes(`Authorization: Bearer ${TOKEN}`), built.command);
        assert.ok(!/ -u /.test(built.command), built.command);
    }
});

test('bitbucket create-pull-request: missing base/head/title each raise a typed ERROR naming the field', () => {
    for (const [key, re] of [['base', /"base" branch is required/], ['head', /"head" branch is required/], ['title', /"title" is required/]]) {
        const { [key]: _drop, ...rest } = PR_PARAMS;
        assert.throws(() => buildCreatePrCommand({ ...rest, os: 'linux' }), re, `expected error for missing ${key}`);
    }
});

test('bitbucket create-pull-request: missing workspace/repo raises a typed ERROR naming the expected remote shape', () => {
    assert.throws(
        () => buildCreatePrCommand({ ...PR_PARAMS, repoRef: { workspace: 'kumaakh' } }),
        (err) => /^ERROR: VCSModule: bitbucket "create-pull-request" needs workspace and repo \(missing: repo\)/.test(err.message)
            && err.message.includes('git@bitbucket.org:WORKSPACE/REPO.git'),
    );
});

test('bitbucket create-pull-request: a stray slash in workspace or repo is rejected, not URL-encoded whole', () => {
    for (const [key, value] of [['workspace', 'kumaakh/extra'], ['repo', 'apra-analytics/extra']]) {
        assert.throws(
            () => buildCreatePrCommand({ ...PR_PARAMS, repoRef: { ...REPO_REF, [key]: value } }),
            (err) => err.message.startsWith(`ERROR: VCSModule: bitbucket "create-pull-request" got a '/' inside ${key}`),
            `expected a typed ERROR for a stray slash in ${key}`,
        );
    }
});

// -----------------------------------------------------------------------------
// (3) interpret contract -- no guessed already-exists dialect; the caller
// probes for an existing open PR instead.
// -----------------------------------------------------------------------------

test('bitbucket create-pull-request: interpret declares 2xx success + probeExistingOnFailure, and NO guessed already-exists status/pattern', () => {
    const built = buildCreatePrCommand({ ...PR_PARAMS, os: 'linux' });
    assert.deepEqual(built.interpret, { successStatusRange: [200, 299], probeExistingOnFailure: true });
});

// -----------------------------------------------------------------------------
// (3b) find-pull-request / update-pull-request (existing-PR update parity).
// -----------------------------------------------------------------------------

const FIND_PARAMS = Object.freeze({
    provider: 'bitbucket', repoRef: REPO_REF, base: 'main', head: 'fleet-sprint/feat-x', token: TOKEN,
});

test('bitbucket find-pull-request: GET open PRs filtered by source+destination branch, BBQL fully percent-encoded (no literal double quote reaches the shell)', () => {
    for (const os of ['linux', 'windows']) {
        const built = buildFindPrCommand({ ...FIND_PARAMS, os });
        assert.equal(built.action, 'find-pull-request');
        assert.match(built.command, os === 'linux' ? /^curl -sS -X GET / : /^curl\.exe -sS -X GET /);
        assert.ok(built.command.includes(`-H 'Authorization: Bearer ${TOKEN}'`) && !/ -u /.test(built.command), built.command);
        const expectedUrl = `${API_BASE}/pullrequests?state=OPEN&q=`
            + encodeURIComponent('source.branch.name="fleet-sprint/feat-x" AND destination.branch.name="main"')
            + '&fields=' + encodeURIComponent('values.id,values.title,values.description,values.summary.raw,values.links.html.href,values.source.repository.full_name');
        assert.ok(built.command.endsWith(` '${expectedUrl}'`), `unexpected URL: ${built.command}`);
        assert.ok(!built.command.includes('"'), `no literal double quote may reach the member shell: ${built.command}`);
        assert.ok(!built.logSafeCommand.includes(TOKEN), built.logSafeCommand);
    }
});

test('bitbucket find-pull-request: a double quote inside a branch name is BBQL-escaped, then percent-encoded', () => {
    const built = buildFindPrCommand({ ...FIND_PARAMS, head: 'feat/"x"', os: 'linux' });
    assert.ok(built.command.includes(encodeURIComponent('source.branch.name="feat/\\"x\\""')), built.command);
});

test('bitbucket find-pull-request: mapResponse reads values[] -> { id, title, body (description), url (links.html.href) }', () => {
    const built = buildFindPrCommand({ ...FIND_PARAMS, os: 'linux' });
    assert.deepEqual(built.mapResponse({
        values: [
            { id: 12, title: 'old', description: 'old body', links: { html: { href: 'https://bitbucket.org/kumaakh/apra-analytics/pull-requests/12' } } },
            { title: 'no id' },
        ],
    }), [{ id: 12, title: 'old', body: 'old body', url: 'https://bitbucket.org/kumaakh/apra-analytics/pull-requests/12' }]);
    assert.deepEqual(built.mapResponse({}), []);
    assert.deepEqual(built.mapResponse(null), []);
});

test('bitbucket find/update: Bearer auth, no -u, build succeeds without a username (posix and powershell)', () => {
    for (const os of ['linux', 'windows']) {
        const find = buildFindPrCommand({ ...FIND_PARAMS, os });
        const upd = buildUpdatePrCommand({ ...FIND_PARAMS, pull_request_id: 3, title: 't', os });
        for (const built of [find, upd]) {
            assert.ok(built.command.includes(`Authorization: Bearer ${TOKEN}`), built.command);
            assert.ok(!/ -u /.test(built.command), built.command);
            assert.ok(built.logSafeCommand.includes(REDACTED) && !built.logSafeCommand.includes(TOKEN), built.logSafeCommand);
        }
    }
});

test('bitbucket update-pull-request: PUT (not PATCH) to /pullrequests/{id} with title + description, body cap applied', () => {
    const built = buildUpdatePrCommand({ ...FIND_PARAMS, pull_request_id: 12, title: 'new title', body: 'new body', os: 'linux' });
    assert.equal(built.action, 'update-pull-request');
    assert.equal(
        built.command,
        "curl -sS -X PUT"
        + ` -H 'Authorization: Bearer ${TOKEN}'`
        + " -H 'Content-Type: application/json'"
        + " -H 'Accept: application/json'"
        + ` ${posixDataBinaryArg()}`
        + " -w '\n%{http_code}'"
        + ' -D -'
        + ` ${API_BASE}/pullrequests/12`,
    );
    assert.deepEqual(stagedJson(built), { title: 'new title', description: 'new body' });
    assert.throws(() => buildUpdatePrCommand({ ...FIND_PARAMS, pull_request_id: '12; rm', title: 't', os: 'linux' }), /a numeric "pull_request_id"/);
    const long = buildUpdatePrCommand({ ...FIND_PARAMS, pull_request_id: 12, title: 't', body: 'x'.repeat(PR_DESCRIPTION_MAX_LENGTH + 3), os: 'linux' });
    assert.deepEqual(long.descriptionTruncated, { originalLength: PR_DESCRIPTION_MAX_LENGTH + 3, maxLength: PR_DESCRIPTION_MAX_LENGTH });
});

function applyInterpret(interpret, status) {
    const [lo, hi] = interpret.successStatusRange;
    return (status >= lo && status <= hi) ? 'success' : 'error';
}

test('bitbucket create-pull-request: 201 -> success, 500 -> error, and a duplicate-PR-shaped 400 also -> error (not guessed as already-exists)', () => {
    const { interpret } = buildCreatePrCommand({ ...PR_PARAMS, os: 'linux' });
    assert.equal(applyInterpret(interpret, 201), 'success');
    assert.equal(applyInterpret(interpret, 500), 'error');
    assert.equal(applyInterpret(interpret, 400), 'error');
});

// -----------------------------------------------------------------------------
// (4) pullRequestResponse.map -- flat id, NESTED links.html.href.
// -----------------------------------------------------------------------------

test('bitbucket pullRequestResponse.map: reads the flat id and the nested links.html.href from a real-shaped response body', async () => {
    const { BitbucketVCS } = await import('../fleet-sprint/vcs-providers/bitbucket.mjs');
    const body = {
        id: 7,
        links: { html: { href: 'https://bitbucket.org/kumaakh/apra-analytics/pull-requests/7' } },
    };
    assert.deepEqual(BitbucketVCS.pullRequestResponse.map(body), {
        id: 7,
        url: 'https://bitbucket.org/kumaakh/apra-analytics/pull-requests/7',
    });
    assert.equal(BitbucketVCS.pullRequestResponse.idField, 'id');
    assert.equal(BitbucketVCS.pullRequestResponse.webUrlField, 'links.html.href');
});

test('bitbucket pullRequestResponse.map: a missing nested links.html.href degrades to url:null, never throws', async () => {
    const { BitbucketVCS } = await import('../fleet-sprint/vcs-providers/bitbucket.mjs');
    for (const body of [{ id: 7 }, { id: 7, links: {} }, { id: 7, links: { html: {} } }, {}, null, undefined]) {
        assert.doesNotThrow(() => BitbucketVCS.pullRequestResponse.map(body));
        const mapped = BitbucketVCS.pullRequestResponse.map(body);
        assert.equal(mapped.url, null, `expected url:null for ${JSON.stringify(body)}`);
    }
});

// -----------------------------------------------------------------------------
// (5) capabilities() -- canOpenPullRequest is now true; capabilitiesForHost
// is now available (apra-fleet-qeq1.4).
// -----------------------------------------------------------------------------

test('capabilities: a bitbucket.org remote now reports canOpenPullRequest:true (capabilitiesForHost available)', () => {
    for (const url of ['https://bitbucket.org/kumaakh/apra-analytics.git', 'git@bitbucket.org:kumaakh/apra-analytics.git']) {
        assert.deepEqual(capabilities(url), { hasRemote: true, canOpenPullRequest: true, host: 'bitbucket.org' }, url);
    }
});

// -----------------------------------------------------------------------------
// Provisioning args and remedy text: no email anywhere (Bearer API token).
// -----------------------------------------------------------------------------

test('bitbucket buildProvisionArgs: push access supplies workspace + api_token placeholder; no email in args or note', () => {
    const out = BitbucketVCS.buildProvisionArgs({
        base: { member_name: 'm1', provider: 'bitbucket', git_access: 'push' },
        repoRef: { workspace: 'kumaakh', repo: 'apra-analytics' },
        availableSecrets: ['bitbucket_api_token'],
    });
    assert.equal(out.args.workspace, 'kumaakh');
    assert.equal(out.args.api_token, '{{secret.bitbucket_api_token}}');
    assert.ok(!('email' in out.args), JSON.stringify(out.args));
    assert.ok(!/email/i.test(JSON.stringify(out.args)), JSON.stringify(out.args));
    assert.ok(!/email/i.test(out.note ?? ''), out.note);
});

test('bitbucket AUTH_REMEDY_HINT: names bitbucket_api_token, no email', () => {
    const hint = BitbucketVCS.authRemedy.hint;
    assert.ok(hint.includes('bitbucket_api_token'));
    assert.ok(!/email/i.test(hint), hint);
    assert.ok(hint.includes('ssh.bitbucket.org'));
    assert.ok(hint.includes('git@ssh.bitbucket.org:WORKSPACE/REPO.git'));
    assert.ok(!/d{4}-d{2}-d{2}/.test(hint), hint);
});
