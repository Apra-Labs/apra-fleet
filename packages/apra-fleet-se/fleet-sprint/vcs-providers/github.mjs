/**
 * GitHubVCS -- the GitHub provider for VCSModule.classifyFailure(), and (apra-
 * fleet-647.1.5.1) THE manifest entry for everything else GitHub-specific:
 * its default auth mode and its create-pull-request/comment command builders.
 * Before 647.1.5.1 those lived in two separate provider-name-keyed tables in
 * vcs-module.mjs (BUILDERS, DEFAULT_AUTH_MODES) that a new provider had to
 * also edit; now they are fields on THIS descriptor, so adding a provider is
 * one file here, nothing in vcs-module.mjs.
 *
 * Owns ONLY GitHub's own literals and inherits everything portable from
 * GenericGitVCS via `extends` (a GitHub push still fails with plain git and
 * OpenSSH texts, so those must not be duplicated here). Inherited patterns are
 * checked too; this file's patterns are checked FIRST within each kind, so a
 * provider can always sharpen a base verdict without editing the base.
 *
 * PARITY NOTE (apra-fleet-647.1.3.1 AC2): the two members of runner.js's
 * GIT_AUTH_PATTERNS / DOLT_AUTH_PATTERNS that are GitHub-specific live here.
 * Together with GenericGitVCS's six, `provider: 'github'` reproduces those
 * lists EXACTLY -- which is why 'github' is classifyFailure's default provider
 * (see vcs-module.mjs): runner.js applies the full eight unconditionally today,
 * so anything less would be a verdict regression for apra-fleet-647.1.3.2.
 *
 * PURITY: non-global regexes only -- see the note in ./generic-git.mjs.
 *
 * ASCII only.
 */

import { VCS_FAILURE_KINDS as K } from '../errors.mjs';
import { shQuote, shQuoteJson, curlBinary, assertToken, jsonBodyFromFile } from './shell-helpers.mjs';

const GITHUB_API = 'https://api.github.com';
const REDACTED = '***REDACTED***';
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

function assertRepo(repo) {
    const value = String(repo ?? '').trim();
    if (!REPO_RE.test(value)) {
        throw new Error(`ERROR: VCSModule: invalid repo "${repo}" -- expected "owner/name" (e.g. "Apra-Labs/apra-fleet").`);
    }
    return value;
}

/** Build the GitHub REST "create pull request" curl command.
 *  POST /repos/{owner}/{repo}/pulls -- see
 *  https://docs.github.com/en/rest/pulls/pulls#create-a-pull-request */
function buildGitHubCreatePrCommand({ repo, base, head, title, body, token, os, shell, payload_path: payloadPath }) {
    const safeRepo = assertRepo(repo);
    const safeToken = assertToken(token);
    if (!base) throw new Error('ERROR: VCSModule: "base" branch is required to build a create-pull-request command.');
    if (!head) throw new Error('ERROR: VCSModule: "head" branch is required to build a create-pull-request command.');
    if (!title) throw new Error('ERROR: VCSModule: "title" is required to build a create-pull-request command.');

    const payload = { title, head, base };
    if (body !== undefined) payload.body = body;
    const payloadJson = JSON.stringify(payload);
    const bodyArg = jsonBodyFromFile(payloadJson, payloadPath, os, shell, 'create-pull-request');
    const url = `${GITHUB_API}/repos/${safeRepo}/pulls`;

    const buildCurl = (authToken) => [
        `${curlBinary(os)} -sS -X POST`,
        `-H ${shQuote(`Authorization: Bearer ${authToken}`, os, shell)}`,
        `-H ${shQuote('Accept: application/vnd.github+json', os, shell)}`,
        `-H ${shQuote('Content-Type: application/json', os, shell)}`,
        `-H ${shQuote('X-GitHub-Api-Version: 2022-11-28', os, shell)}`,
        bodyArg.arg,
        `-w ${shQuote('\n%{http_code}', os, shell)}`,
        url,
    ].join(' ');

    return {
        provider: 'github',
        action: 'create-pull-request',
        command: buildCurl(safeToken),
        logSafeCommand: buildCurl(REDACTED),
        // The request body, for the caller to stage at payload.path before
        // dispatch (see shell-helpers.mjs jsonBodyFromFile).
        payload: bodyArg.payload,
        // Interpretation contract mirrors the reverted server-side tool
        // (src/tools/create-pull-request.ts) so callers migrating to
        // VCSModule keep the same success/already-exists/error semantics:
        //   - 2xx                          -> success; body has .number/.html_url
        //   - 422 + "already exists" text  -> idempotent success
        //   - anything else                -> error
        interpret: {
            successStatusRange: [200, 299],
            alreadyExistsStatus: 422,
            alreadyExistsPattern: 'already exists',
        },
    };
}

/** Build the GitHub REST "comment on an issue/PR" curl command, used to
 *  annotate an existing PR when a sprint aborts after the PR was already
 *  raised (rather than opening a second PR for the same head).
 *  POST /repos/{owner}/{repo}/issues/{issue_number}/comments -- see
 *  https://docs.github.com/en/rest/issues/comments#create-an-issue-comment */
function buildGitHubCommentCommand({ repo, issue_number: issueNumberParam, pull_request_id: pullRequestId, body, token, os, shell, payload_path: payloadPath }) {
    const safeRepo = assertRepo(repo);
    const safeToken = assertToken(token);
    // A PR is an issue in GitHub's REST model; the provider-neutral
    // pull_request_id is accepted as the issue number.
    const issueNumber = issueNumberParam ?? pullRequestId;
    if (!issueNumber) throw new Error('ERROR: VCSModule: "issue_number" is required to build a comment command.');
    if (!body) throw new Error('ERROR: VCSModule: "body" is required to build a comment command.');

    const payloadJson = JSON.stringify({ body });
    const bodyArg = jsonBodyFromFile(payloadJson, payloadPath, os, shell, 'comment');
    const url = `${GITHUB_API}/repos/${safeRepo}/issues/${issueNumber}/comments`;

    const buildCurl = (authToken) => [
        `${curlBinary(os)} -sS -X POST`,
        `-H ${shQuote(`Authorization: Bearer ${authToken}`, os, shell)}`,
        `-H ${shQuote('Accept: application/vnd.github+json', os, shell)}`,
        `-H ${shQuote('Content-Type: application/json', os, shell)}`,
        `-H ${shQuote('X-GitHub-Api-Version: 2022-11-28', os, shell)}`,
        bodyArg.arg,
        `-w ${shQuote('\n%{http_code}', os, shell)}`,
        url,
    ].join(' ');

    return {
        provider: 'github',
        action: 'comment',
        command: buildCurl(safeToken),
        logSafeCommand: buildCurl(REDACTED),
        // The request body, for the caller to stage at payload.path before
        // dispatch (see shell-helpers.mjs jsonBodyFromFile).
        payload: bodyArg.payload,
        interpret: {
            successStatusRange: [200, 299],
        },
    };
}

// ---------------------------------------------------------------------------
// PR comment list / update / delete (the overflow-comment upsert path)
// ---------------------------------------------------------------------------
//
// GitHub's PR conversation comments are ISSUE comments
// (https://docs.github.com/en/rest/issues/comments). Each listed comment maps
// to the provider-neutral { id, body, ref } shape; `ref` is what the update
// and delete builders take back as `comment_ref`.

/** The numeric PR/issue number for a comment action (pull_request_id or issue_number). */
function assertIssueNumber(params, action) {
    const raw = params.issue_number ?? params.pull_request_id;
    const id = String(raw ?? '').trim();
    if (!/^\d+$/.test(id)) throw new Error(`ERROR: VCSModule: a numeric "pull_request_id" is required to build a github ${action} command.`);
    return id;
}

/** The numeric comment id from a `comment_ref` ({ id }) a list mapping returned. */
function assertCommentId(ref, action) {
    const id = String((ref && ref.id) ?? '').trim();
    if (!/^\d+$/.test(id)) throw new Error(`ERROR: VCSModule: a "comment_ref" with a numeric id (from list-comments) is required to build a github ${action} command.`);
    return id;
}

/** The fixed GitHub REST header set, in the order every builder here emits it. */
function gitHubHeaders(authToken, os, shell, withBody) {
    return [
        `-H ${shQuote(`Authorization: Bearer ${authToken}`, os, shell)}`,
        `-H ${shQuote('Accept: application/vnd.github+json', os, shell)}`,
        ...(withBody ? [`-H ${shQuote('Content-Type: application/json', os, shell)}`] : []),
        `-H ${shQuote('X-GitHub-Api-Version: 2022-11-28', os, shell)}`,
    ];
}

/** Comments per page the list asks for; a page this full may have a next one. */
const GITHUB_COMMENTS_PER_PAGE = 100;

/** GET /repos/{owner}/{repo}/issues/{n}/comments?per_page=100[&page=N]
 *  `params.page` (a positive integer, default 1) selects the page; the
 *  returned `nextPage(respBody)` answers the params for the following page
 *  ({ page }) or null on a short (last) page. */
function buildGitHubListCommentsCommand(params) {
    const { repo, token, os, shell } = params || {};
    const safeRepo = assertRepo(repo);
    const safeToken = assertToken(token);
    const issue = assertIssueNumber(params || {}, 'list-comments');
    const page = Number.isInteger(params.page) && params.page > 1 ? params.page : 1;
    const url = `${GITHUB_API}/repos/${safeRepo}/issues/${issue}/comments?per_page=${GITHUB_COMMENTS_PER_PAGE}${page > 1 ? `&page=${page}` : ''}`;
    const buildCurl = (authToken) => [
        `${curlBinary(os)} -sS -X GET`,
        ...gitHubHeaders(authToken, os, shell, false),
        `-w ${shQuote('\n%{http_code}', os, shell)}`,
        shQuote(url, os, shell),
    ].join(' ');
    return {
        provider: 'github',
        action: 'list-comments',
        command: buildCurl(safeToken),
        logSafeCommand: buildCurl(REDACTED),
        interpret: { successStatusRange: [200, 299] },
        nextPage: (respBody) => (Array.isArray(respBody) && respBody.length >= GITHUB_COMMENTS_PER_PAGE ? { page: page + 1 } : null),
        /** 2xx body ([...]) -> [{ id, body, ref: { id }, webUrl? }] (webUrl: the comment's html_url). */
        mapResponse: (respBody) => (Array.isArray(respBody) ? respBody : [])
            .filter((c) => c && (typeof c.id === 'number' || (typeof c.id === 'string' && /^\d+$/.test(c.id))))
            .map((c) => ({
                id: String(c.id),
                body: typeof c.body === 'string' ? c.body : '',
                ref: { id: c.id },
                ...(typeof c.html_url === 'string' ? { webUrl: c.html_url } : {}),
            })),
    };
}

/** PATCH /repos/{owner}/{repo}/issues/comments/{comment_id} with { body }. */
function buildGitHubUpdateCommentCommand(params) {
    const { repo, token, os, shell, body, comment_ref: ref, payload_path: payloadPath } = params || {};
    const safeRepo = assertRepo(repo);
    const safeToken = assertToken(token);
    const commentId = assertCommentId(ref, 'update-comment');
    if (typeof body !== 'string') throw new Error('ERROR: VCSModule: "body" (a string; empty is allowed) is required to build an update-comment command.');
    const bodyArg = jsonBodyFromFile(JSON.stringify({ body }), payloadPath, os, shell, 'update-comment');
    const url = `${GITHUB_API}/repos/${safeRepo}/issues/comments/${commentId}`;
    const buildCurl = (authToken) => [
        `${curlBinary(os)} -sS -X PATCH`,
        ...gitHubHeaders(authToken, os, shell, true),
        bodyArg.arg,
        `-w ${shQuote('\n%{http_code}', os, shell)}`,
        url,
    ].join(' ');
    return {
        provider: 'github',
        action: 'update-comment',
        command: buildCurl(safeToken),
        logSafeCommand: buildCurl(REDACTED),
        payload: bodyArg.payload,
        interpret: { successStatusRange: [200, 299] },
    };
}

/** DELETE /repos/{owner}/{repo}/issues/comments/{comment_id} (204 on success). */
function buildGitHubDeleteCommentCommand(params) {
    const { repo, token, os, shell, comment_ref: ref } = params || {};
    const safeRepo = assertRepo(repo);
    const safeToken = assertToken(token);
    const commentId = assertCommentId(ref, 'delete-comment');
    const url = `${GITHUB_API}/repos/${safeRepo}/issues/comments/${commentId}`;
    const buildCurl = (authToken) => [
        `${curlBinary(os)} -sS -X DELETE`,
        ...gitHubHeaders(authToken, os, shell, false),
        `-w ${shQuote('\n%{http_code}', os, shell)}`,
        url,
    ].join(' ');
    return {
        provider: 'github',
        action: 'delete-comment',
        command: buildCurl(safeToken),
        logSafeCommand: buildCurl(REDACTED),
        interpret: { successStatusRange: [200, 299] },
    };
}

/** Map one GitHub pull object (list or single) to the provider-neutral
 *  { id, title, body, url } shape the existing-PR update path reads. */
function mapGitHubPull(pr) {
    const src = (pr && typeof pr === 'object') ? pr : {};
    const id = typeof src.number === 'number' && Number.isFinite(src.number) ? src.number : null;
    return {
        id,
        title: typeof src.title === 'string' ? src.title : '',
        body: typeof src.body === 'string' ? src.body : '',
        url: typeof src.html_url === 'string' ? src.html_url : null,
    };
}

/** Build the GitHub REST "find the open pull request for head -> base" curl
 *  command, used on the already-exists path to learn the existing PR's
 *  number and current body (the create call's 422 carries neither).
 *  GET /repos/{owner}/{repo}/pulls?head={owner}:{branch}&base={base}&state=open
 *  -- see https://docs.github.com/en/rest/pulls/pulls#list-pull-requests
 *  The URL carries '&', so it is quoted like every other argument. */
function buildGitHubFindPrCommand({ repo, base, head, token, os, shell }) {
    const safeRepo = assertRepo(repo);
    const safeToken = assertToken(token);
    if (!base) throw new Error('ERROR: VCSModule: "base" branch is required to build a find-pull-request command.');
    if (!head) throw new Error('ERROR: VCSModule: "head" branch is required to build a find-pull-request command.');
    const owner = safeRepo.split('/')[0];
    const query = `head=${encodeURIComponent(`${owner}:${head}`)}&base=${encodeURIComponent(base)}&state=open&per_page=10`;
    const url = `${GITHUB_API}/repos/${safeRepo}/pulls?${query}`;

    const buildCurl = (authToken) => [
        `${curlBinary(os)} -sS -X GET`,
        `-H ${shQuote(`Authorization: Bearer ${authToken}`, os, shell)}`,
        `-H ${shQuote('Accept: application/vnd.github+json', os, shell)}`,
        `-H ${shQuote('X-GitHub-Api-Version: 2022-11-28', os, shell)}`,
        `-w ${shQuote('\n%{http_code}', os, shell)}`,
        shQuote(url, os, shell),
    ].join(' ');

    return {
        provider: 'github',
        action: 'find-pull-request',
        command: buildCurl(safeToken),
        logSafeCommand: buildCurl(REDACTED),
        interpret: { successStatusRange: [200, 299] },
        /** 2xx body (an array of pulls) -> [{ id, title, body, url }]. */
        mapResponse: (respBody) => (Array.isArray(respBody) ? respBody.map(mapGitHubPull).filter((p) => p.id !== null) : []),
    };
}

/** Build the GitHub REST "update a pull request" curl command (title + body).
 *  PATCH /repos/{owner}/{repo}/pulls/{pull_number} -- see
 *  https://docs.github.com/en/rest/pulls/pulls#update-a-pull-request */
function buildGitHubUpdatePrCommand({ repo, pull_request_id: pullRequestId, title, body, token, os, shell, payload_path: payloadPath }) {
    const safeRepo = assertRepo(repo);
    const safeToken = assertToken(token);
    const id = String(pullRequestId ?? '').trim();
    if (!/^\d+$/.test(id)) throw new Error('ERROR: VCSModule: a numeric "pull_request_id" is required to build an update-pull-request command.');
    if (!title) throw new Error('ERROR: VCSModule: "title" is required to build an update-pull-request command.');

    const payload = { title };
    if (body !== undefined) payload.body = body;
    const payloadJson = JSON.stringify(payload);
    const bodyArg = jsonBodyFromFile(payloadJson, payloadPath, os, shell, 'update-pull-request');
    const url = `${GITHUB_API}/repos/${safeRepo}/pulls/${id}`;

    const buildCurl = (authToken) => [
        `${curlBinary(os)} -sS -X PATCH`,
        `-H ${shQuote(`Authorization: Bearer ${authToken}`, os, shell)}`,
        `-H ${shQuote('Accept: application/vnd.github+json', os, shell)}`,
        `-H ${shQuote('Content-Type: application/json', os, shell)}`,
        `-H ${shQuote('X-GitHub-Api-Version: 2022-11-28', os, shell)}`,
        bodyArg.arg,
        `-w ${shQuote('\n%{http_code}', os, shell)}`,
        url,
    ].join(' ');

    return {
        provider: 'github',
        action: 'update-pull-request',
        command: buildCurl(safeToken),
        logSafeCommand: buildCurl(REDACTED),
        // The request body, for the caller to stage at payload.path before
        // dispatch (see shell-helpers.mjs jsonBodyFromFile).
        payload: bodyArg.payload,
        interpret: { successStatusRange: [200, 299] },
        mapResponse: (respBody) => mapGitHubPull(respBody),
    };
}

// ---------------------------------------------------------------------------
// Pull-request RESPONSE mapping (apra-fleet-lzfv.4)
// ---------------------------------------------------------------------------
//
// GitHub's create-pull-request 2xx body carries the PR number as `number` and
// the browsable page as `html_url`. That mapping was previously IMPLICIT -- a
// consumer (runner.js's raiseVcsPrForMember) read `html_url` off the body
// directly, which is a GitHub dialect literal living in a provider-agnostic
// caller. It is declared here instead, so a provider whose body speaks a
// different dialect (see ./azure-devops.mjs: `pullRequestId`, and no web-URL
// field at all) is read through the SAME descriptor hook rather than a caller
// branch. See ./index.mjs for the contract.

const PR_ID_FIELD = 'number';
const PR_WEB_URL_FIELD = 'html_url';

/** Map a GitHub create-pull-request response body to { id, url }. Reads the
 *  DECLARED field names above rather than hardcoding them a second time, and
 *  reproduces runner.js's historical behavior exactly: a missing or non-string
 *  `html_url` yields `url: null` rather than a guessed URL. `ctx` is unused --
 *  GitHub's body already carries the browsable URL. */
function mapPullRequestResponse(body, _ctx) {
    const source = (body && typeof body === 'object') ? body : {};
    const rawId = source[PR_ID_FIELD];
    let id = null;
    if (typeof rawId === 'number' && Number.isFinite(rawId)) id = rawId;
    else if (typeof rawId === 'string' && /^\d+$/.test(rawId.trim())) id = Number(rawId.trim());
    const rawUrl = source[PR_WEB_URL_FIELD];
    return { id, url: typeof rawUrl === 'string' ? rawUrl : null };
}

const pullRequestResponse = Object.freeze({
    idField: PR_ID_FIELD,
    webUrlField: PR_WEB_URL_FIELD,
    // The web URL is READ from the body, never constructed, so there is no
    // template -- contrast ./azure-devops.mjs.
    webUrlTemplate: null,
    map: mapPullRequestResponse,
});

/** GitHub's credential-rejection literals. "remote: Invalid username or
 *  token/password" is what a git push over HTTPS gets back from GitHub with a
 *  dead PAT; "Bad credentials" is the REST API's equivalent, which reaches us
 *  through the curl commands VCSModule builds. Both mean the token itself is
 *  no longer good -- re-provisioning is the remedy, so AUTH_EXPIRED. */
const AUTH_EXPIRED = [
    /remote: Invalid username or (token|password)/i,
    /Bad credentials/i,
];

// DELIBERATELY ABSENT, and not an oversight: GitHub texts that are NOT in
// runner.js's pattern tables today -- scope/permission refusals ("Resource not
// accessible by integration", the vague "remote: Repository not found" for a
// private repo) and throttling ("API rate limit exceeded", "secondary rate
// limit"). Each classifies as 'unknown' today, so adding it here would CHANGE
// the verdict apra-fleet-647.1.3.2 must preserve: a rate-limit text would newly
// become retryable, a permission refusal would newly trigger the auth
// self-heal. Widening the taxonomy is a real behavior change and belongs in its
// own bead with its own tests, not smuggled in under a no-verdict-change
// consolidation.
//
// The ONE exception, added deliberately and with its own tests: the
// workflow-file permission refusal below. It is not merely "unknown today" --
// it is actively MISREAD today (see the block comment on
// WORKFLOW_PERMISSION_REFUSAL), which is a different situation from the
// under-matched texts listed above.

// ---------------------------------------------------------------------------
// Workflow-file permission refusal (the permission-scope axis)
// ---------------------------------------------------------------------------
//
// git's stderr for a push that touches .github/workflows/** with a credential
// that was never granted the Workflows permission looks like:
//
//   ! [remote rejected] feat/x -> feat/x (refusing to allow a GitHub App to
//       create or update workflow .github/workflows/ci.yml without workflows
//       permission)
//   error: failed to push some refs to 'https://github.com/owner/repo.git'
//
// Two things about that text matter, and both are why this rule needs the
// `permissionScope` hook below rather than a plain entry in `rules`:
//
//  1. The trailing "error: failed to push some refs to ..." line is git's
//     UNIVERSAL reaction to ANY rejected push -- a non-fast-forward, a
//     protected-branch refusal, a hook rejection, this. GenericGitVCS's
//     DIVERGED table matches it, and DIVERGED outranks both AUTH kinds in
//     KIND_PRECEDENCE, so precedence alone reads this as a divergence and the
//     caller answers a permission refusal with a doomed `pull --rebase`.
//  2. The identity was understood perfectly; the PRINCIPAL simply was never
//     granted the permission. Re-minting the SAME credential (which is all the
//     provision_vcs_auth self-heal does) produces a token with the SAME
//     permission set and the SAME refusal, forever.
//
// So this is AUTH_DENIED ("identity understood, access refused" -- errors.mjs)
// and it must WIN over the DIVERGED tail, and it must NOT be self-healed. Both
// of those follow from declaring it under `permissionScope` (see
// ./index.mjs's descriptor contract); the SAME array is also listed under
// rules[AUTH_DENIED] so the kind is discoverable by pattern-table readers and
// by any caller that walks `rules` directly.
//
// Wordings: GitHub emits a different subject noun per credential type. The
// GitHub App and Personal Access Token wordings are the two the fleet can
// actually produce (fleet-minted installation tokens, and an operator-supplied
// PAT); the OAuth App wording is the same refusal from a credential type the
// fleet does not mint but a member may nonetheless be configured with, and
// leaving it out would silently return it to the DIVERGED misreading above.
// The trailing noun differs too ("without workflows permission" for an App,
// "without workflow scope" for a PAT/OAuth App), so the patterns stop at the
// stable "to create or update workflow" stem rather than pinning the tail.
const WORKFLOW_PERMISSION_REFUSAL = [
    /refusing to allow a GitHub App to create or update workflow/i,
    /refusing to allow a Personal Access Token to create or update workflow/i,
    /refusing to allow an? OAuth App to create or update workflow/i,
];

/** The operator referral for a workflow-permission refusal: WHICH workflow
 *  file(s) were refused, WHAT the credential is missing, and the remedy --
 *  stated as an operator action, never as "it will retry", because nothing
 *  here retries.
 *
 *  Stateless: the /g regex is constructed fresh on every call (a hoisted /g
 *  regex would carry `lastIndex` between classifyFailure calls and make the
 *  same input describe differently on a second call -- see the PURITY note in
 *  this file's header and in ./generic-git.mjs).
 *
 *  @param {string} raw - the raw stderr the refusal was classified from
 *  @returns {string} an ASCII operator-facing referral
 */
function describeWorkflowPermissionRefusal(raw) {
    const text = String(raw == null ? '' : raw);
    const matched = text.match(/\.github\/workflows\/[A-Za-z0-9._/-]+/g) || [];
    // Strip punctuation git/GitHub wraps the path in (a quote, a closing
    // paren's neighbouring period, ...) and de-duplicate while preserving the
    // order the refusal listed them in.
    const paths = [...new Set(matched.map((p) => p.replace(/[.,'"]+$/, '')))];
    const which = paths.length > 0
        ? `workflow file(s) ${paths.join(', ')}`
        : 'one or more files under .github/workflows/';
    return (
        `GitHub refused this push because the credential the member is pushing with was never granted the 'workflows' permission, ` +
        `so it may not create or update ${which}. This is a permission-scope refusal, not a stale credential and not a divergence: ` +
        `re-minting the same credential yields the same permission set and the same refusal, so no self-heal, no retry and no pull --rebase is attempted. ` +
        'OPERATOR REMEDY (required before this push can ever succeed): grant the fleet GitHub App the "Workflows" repository permission ' +
        '(Read and write) in its App settings, accept the updated permission request on the repository installation, then re-register/re-provision ' +
        'the member with a git_access level that requests that permission. Until an operator does that, re-running the sprint will not help.'
    );
}

/** The permission-scope axis for GitHub (see ./index.mjs's descriptor
 *  contract). Declared as the SAME array that rules[AUTH_DENIED] carries, so
 *  the two can never drift apart. */
const permissionScope = Object.freeze({
    rules: Object.freeze(WORKFLOW_PERMISSION_REFUSAL),
    describe: describeWorkflowPermissionRefusal,
});

/** Best-effort GitHub provider code, purely DIAGNOSTIC: never branch on it --
 *  branch on `kind`. Returns the HTTP status git/curl surfaced (e.g. '403'
 *  from git's "The requested URL returned error: 403", or the trailing status
 *  code the VCSModule curl commands append via -w '\n%{http_code}'), else null.
 *
 * Constructed in-function rather than hoisted: these are exec/match calls on
 * patterns that must never carry `lastIndex` state between classifyFailure
 * calls (AC3 purity).
 */
function extractProviderCode(raw) {
    const text = String(raw == null ? '' : raw);
    const urlError = text.match(/requested URL returned error:\s*(\d{3})/i);
    if (urlError) return urlError[1];
    const httpStatus = text.match(/\bHTTP(?:\/[\d.]+)?\s+(\d{3})\b/);
    if (httpStatus) return httpStatus[1];
    const trailing = text.match(/(?:^|\n)\s*(\d{3})\s*$/);
    if (trailing) return trailing[1];
    return null;
}

/** Host-recognition for VCSModule.capabilities() (apra-fleet-647.1.4.1).
 *  `github.com` itself plus GitHub Enterprise Server hosts, which have no
 *  fixed domain -- an operator names theirs anything ("github.mycompany.com",
 *  "ghe.internal", ...) -- so there is no closed literal list to match
 *  against. The portable signal every such host shares is the vendor name
 *  itself appearing in the hostname; a host with no "github" substring (Azure
 *  DevOps' dev.azure.com, GitLab's gitlab.com or a self-hosted
 *  gitlab.example.com, ...) is deliberately left to GenericGitVCS's
 *  catch-all rather than guessed at here. */
function matchesHost(host) {
    return typeof host === 'string' && /github/i.test(host);
}

/** github.com and its ssh/www aliases -- ANCHORED. Kept character-for-
 *  character in step with src/utils/vcs-provider-detect.ts's
 *  GITHUB_HOST_RE (the registration-time half of the same decision). */
const AUTH_HOST_RE = /^(?:www\.|ssh\.)?github\.com$/i;

/** Host-recognition for the CREDENTIAL-PROVISIONING axis
 *  (resolveVcsAuthProviderForHost() in ./index.mjs), deliberately NARROWER
 *  than matchesHost() above.
 *
 *  matchesHost() is a substring test on purpose: it answers "can this host
 *  open a pull request?" for capabilities(), and a GitHub Enterprise Server
 *  install has no fixed domain, so the vendor name in the hostname is the
 *  only portable signal (pinned by test/vcs-capabilities-table.test.mjs).
 *  Answering YES there costs nothing -- the worst case is a PR attempt that
 *  fails.
 *
 *  Auto-PROVISIONING is a different risk class entirely: it mints a real
 *  GitHub App push credential and points it at the host. A substring test
 *  would let a lookalike domain ("mygithubmirror.attacker.io",
 *  "github.com.evil.example") claim this provider and receive that
 *  credential -- exactly the leak src/utils/vcs-provider-detect.ts anchors
 *  against on the registration-time path. So GitHub Enterprise is NOT
 *  auto-detected for auth on either side: an operator registers a GHE
 *  member with an explicit `vcs_provider`. */
function matchesHostForAuth(host) {
    return typeof host === 'string' && AUTH_HOST_RE.test(host.trim());
}

/** Every host this provider matches can open a PR via the REST call
 *  buildGitHubCreatePrCommand() builds -- github.com and GitHub Enterprise
 *  Server alike speak the same `/repos/{owner}/{repo}/pulls` shape. */
function capabilitiesForHost(_host) {
    return { canOpenPullRequest: true };
}

// ---------------------------------------------------------------------------
// Engine CI gate axis (see ../ci-gate.mjs and ./index.mjs's `ciGate` contract)
// ---------------------------------------------------------------------------
//
// The orchestrator -- never a doer -- triggers and awaits the target repo's
// CI workflow on the sprint branch head, so "CI is green" becomes an
// engine-verified fact handed to the reviewer instead of an acceptance
// criterion a doer dispatch cannot satisfy (a doer's credential is refused
// workflow_dispatch with HTTP 403 "Resource not accessible by integration").
//
// Every GitHub REST literal the gate needs lives HERE; ../ci-gate.mjs only
// sequences the five actions below and reads their answers through the parse
// hooks, so it never learns a GitHub field name. All five are plain curl
// commands built the same way as the PR builders above (token placeholder
// substituted server-side by vcs_credential_exec, -w '\n%{http_code}' status
// trailer), so they run through the same credential handoff.
//
// REST endpoints:
//   branch-head GET  /repos/{r}/branches/{branch}
//   find-runs   GET  /repos/{r}/actions/workflows/{wf}/runs?head_sha={sha}
//   dispatch    POST /repos/{r}/actions/workflows/{wf}/dispatches {ref}
//   get-run     GET  /repos/{r}/actions/runs/{id}
//   list-jobs   GET  /repos/{r}/actions/runs/{id}/jobs

const CI_WORKFLOW_RE = /^[A-Za-z0-9._-]+$/;
const CI_SHA_RE = /^[0-9a-f]{7,64}$/i;
const CI_BRANCH_RE = /^[A-Za-z0-9._/-]+$/;

function assertCiParam(value, re, label) {
    const text = String(value ?? '');
    if (!re.test(text)) {
        throw new Error(`ERROR: VCSModule: invalid CI gate ${label} "${value}".`);
    }
    return text;
}

/** Build one CI-gate curl command. `action` is one of the five above. */
function buildGitHubCiCommand(action, { repo, workflow, branch, sha, runId, token, os, shell }) {
    const safeRepo = assertRepo(repo);
    const safeToken = assertToken(token);
    const base = `${GITHUB_API}/repos/${safeRepo}`;
    let method = 'GET';
    let url;
    let payloadJson = null;
    switch (action) {
        case 'branch-head':
            url = `${base}/branches/${assertCiParam(branch, CI_BRANCH_RE, 'branch')}`;
            break;
        case 'find-runs':
            url = `${base}/actions/workflows/${assertCiParam(workflow, CI_WORKFLOW_RE, 'workflow')}/runs?head_sha=${assertCiParam(sha, CI_SHA_RE, 'head sha')}&per_page=20`;
            break;
        case 'dispatch':
            method = 'POST';
            url = `${base}/actions/workflows/${assertCiParam(workflow, CI_WORKFLOW_RE, 'workflow')}/dispatches`;
            payloadJson = JSON.stringify({ ref: assertCiParam(branch, CI_BRANCH_RE, 'branch') });
            break;
        case 'get-run':
            url = `${base}/actions/runs/${assertCiParam(runId, /^\d+$/, 'run id')}`;
            break;
        case 'list-jobs':
            url = `${base}/actions/runs/${assertCiParam(runId, /^\d+$/, 'run id')}/jobs?per_page=100`;
            break;
        default:
            throw new Error(`ERROR: VCSModule: unknown CI gate action "${action}".`);
    }
    const buildCurl = (authToken) => [
        `${curlBinary(os)} -sS -X ${method}`,
        `-H ${shQuote(`Authorization: Bearer ${authToken}`, os, shell)}`,
        `-H ${shQuote('Accept: application/vnd.github+json', os, shell)}`,
        `-H ${shQuote('X-GitHub-Api-Version: 2022-11-28', os, shell)}`,
        ...(payloadJson !== null
            ? [`-H ${shQuote('Content-Type: application/json', os, shell)}`, `-d ${shQuoteJson(payloadJson, os, shell)}`]
            : []),
        `-w ${shQuote('\n%{http_code}', os, shell)}`,
        shQuote(url, os, shell),
    ].join(' ');
    return {
        provider: 'github',
        action: `ci-${action}`,
        command: buildCurl(safeToken),
        logSafeCommand: buildCurl(REDACTED),
    };
}

function normalizeGitHubRun(run) {
    if (!run || typeof run !== 'object') return null;
    const id = typeof run.id === 'number' || (typeof run.id === 'string' && /^\d+$/.test(run.id)) ? String(run.id) : null;
    if (!id) return null;
    return {
        id,
        url: typeof run.html_url === 'string' ? run.html_url : null,
        headSha: typeof run.head_sha === 'string' ? run.head_sha : null,
        status: typeof run.status === 'string' ? run.status : null,
        conclusion: typeof run.conclusion === 'string' ? run.conclusion : null,
        createdAt: typeof run.created_at === 'string' ? run.created_at : null,
    };
}

const githubCiGate = Object.freeze({
    /** What an operator must grant for the gate to trigger a run. Quoted
     *  verbatim into the FAILED-TO-RUN log line. */
    requiredPermission: "actions:write on the workflow (GitHub App 'Actions' repository permission: Read and write)",
    build: buildGitHubCiCommand,
    /** A trigger/read refusal that is a missing permission, not a transient
     *  failure: 403, or GitHub's integration-scope wording at any status. */
    isPermissionRefusal(status, text) {
        return status === 403 || /Resource not accessible by (integration|personal access token)/i.test(String(text || ''));
    },
    parseBranchHead(body) {
        const sha = body && body.commit && typeof body.commit.sha === 'string' ? body.commit.sha : null;
        return sha && CI_SHA_RE.test(sha) ? sha : null;
    },
    /** Newest run in a find-runs listing whose head sha is exactly `sha`. */
    parseFindRuns(body, sha) {
        const runs = body && Array.isArray(body.workflow_runs) ? body.workflow_runs : [];
        const matching = runs.map(normalizeGitHubRun).filter((r) => r && r.headSha === sha);
        matching.sort((a, b) => Number(b.id) - Number(a.id));
        return matching[0] || null;
    },
    parseRun: normalizeGitHubRun,
    isRunComplete(run) {
        return !!run && run.status === 'completed';
    },
    isRunSuccess(run) {
        return !!run && run.conclusion === 'success';
    },
    parseJobs(body) {
        const jobs = body && Array.isArray(body.jobs) ? body.jobs : [];
        return jobs.map((j) => ({
            name: typeof j.name === 'string' ? j.name : '(unnamed job)',
            conclusion: typeof j.conclusion === 'string' ? j.conclusion : (typeof j.status === 'string' ? j.status : 'unknown'),
        }));
    },
});

/**
 * Why GitHub refused a call made with a member's own token, and the fix that
 * fits, from the status, the response headers and the body fields. The
 * X-GitHub-SSO value carries a sign-in link, so it is never quoted.
 * https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api
 * @param {{ status: number|null, headers: Record<string, string>, body: any }} answer
 * @returns {{ text: string, rateLimited?: boolean }|null} null: nothing to add
 */
function explainTokenFailure({ status, headers = {}, body }) {
    if ([301, 302, 307, 308].includes(status)) {
        return { text: 'the repository was renamed or moved: point the origin remote at its current address.' };
    }
    if (status !== 403 && status !== 404 && status !== 429) return null;
    const header = (name) => String(headers[name] ?? '').trim();
    const docs = String((body && body.documentation_url) || '');
    const message = String((body && body.message) || '');
    if (status !== 404) {
        const wait = /^\d+$/.test(header('retry-after')) ? ` Retry after ${header('retry-after')} seconds.` : '';
        if (header('x-ratelimit-remaining') === '0') {
            const reset = /^\d{1,11}$/.test(header('x-ratelimit-reset')) ? ` It resets at ${new Date(Number(header('x-ratelimit-reset')) * 1000).toISOString()}.` : '';
            return { rateLimited: true, text: `the hourly API rate limit of this token is used up; the token itself is fine.${reset || wait}` };
        }
        if (status === 429 || wait || /rate-limit/i.test(docs) || /secondary rate limit/i.test(message)) {
            return { rateLimited: true, text: `GitHub's secondary rate limit was hit (too many requests in a short time); the token itself is fine.${wait || ' Wait a few minutes before the next try.'}` };
        }
    }
    if (/^required\b/i.test(header('x-github-sso')) || /saml|single-sign-on/i.test(docs)) {
        return { text: 'the organization requires single sign-on and this token is not approved for it: authorize the existing token for the organization in the GitHub token settings ("Configure SSO").' };
    }
    const list = (name) => header(name).split(',').map((s) => s.trim()).filter(Boolean);
    const accepted = list('x-accepted-oauth-scopes');
    const classicLacks = 'x-oauth-scopes' in headers && accepted.length > 0 && !accepted.some((s) => list('x-oauth-scopes').includes(s));
    if (status === 403 && (classicLacks || /not accessible by personal access token/i.test(message))) {
        return { text: 'the token needs permission for pull requests on that repository (fine-grained token: access to the repository and "Pull requests: Read and write"; classic token: the "repo" scope).' };
    }
    return { text: `possible causes: the token has no permission for pull requests on that repository, it cannot see the repository, the organization has not approved it (single sign-on or its token policy) or allows only listed IP addresses, or the repository is archived${status === 404 ? '; or the origin address is wrong' : ''}.` };
}

export const GitHubVCS = Object.freeze({
    name: 'github',
    extends: 'generic-git',
    rules: Object.freeze({
        [K.AUTH_EXPIRED]: AUTH_EXPIRED,
        // apra-fleet: the workflow-file permission refusal. AUTH_DENIED
        // because the identity was understood and the PRINCIPAL lacks the
        // permission -- see WORKFLOW_PERMISSION_REFUSAL above. The same array
        // is declared under `permissionScope` below, which is what makes it
        // outrank git's generic DIVERGED tail and skip the auth self-heal.
        [K.AUTH_DENIED]: WORKFLOW_PERMISSION_REFUSAL,
    }),
    permissionScope,
    extractProviderCode,
    matchesHost,
    matchesHostForAuth,
    capabilitiesForHost,
    // apra-fleet-647.1.5.1: GitHub's own default auth mode (App, never PAT --
    // see vcs-module.mjs resolveProvider()'s header note on why this must stay
    // 'github-app') and its command builders. A provider descriptor need not
    // declare `defaultAuthMode`/`builders` at all (see ./generic-git.mjs,
    // ./dolt.mjs -- classification-only providers that are not a member-facing
    // VCS auth backend); declaring `defaultAuthMode` (even as `null`) is what
    // makes a provider part of resolveProvider()'s/buildVcsCommand()'s known
    // vocabulary -- see ./index.mjs's isAuthBackend().
    defaultAuthMode: 'github-app',
    // Used only when the fleet server has no GitHub App (see ./index.mjs).
    existingCredentialRemedy: Object.freeze({
        setup: 'Fix: configure a GitHub App with setup_git_app, or deploy a personal access token on the member with provision_vcs_auth (provider github, github_mode pat); a personal access token needs permission to push and to open pull requests.',
        explain: explainTokenFailure,
    }),
    // apra-fleet-lzfv.4: GitHub's create-pull-request response dialect, stated
    // explicitly instead of left implicit in a caller (see above).
    pullRequestResponse,
    // Engine CI gate axis (see above and ./index.mjs supportsCiGate()).
    ciGate: githubCiGate,
    builders: Object.freeze({
        'create-pull-request': buildGitHubCreatePrCommand,
        comment: buildGitHubCommentCommand,
        'find-pull-request': buildGitHubFindPrCommand,
        'update-pull-request': buildGitHubUpdatePrCommand,
        'list-comments': buildGitHubListCommentsCommand,
        'update-comment': buildGitHubUpdateCommentCommand,
        'delete-comment': buildGitHubDeleteCommentCommand,
    }),
    // An issue comment's create/update/list response carries its browser
    // link as html_url
    // (https://docs.github.com/en/rest/issues/comments#create-an-issue-comment);
    // without it the PR page's #issuecomment-<id> anchor is the same link.
    commentWebUrl: ({ response, ref, prUrl }) => {
        const r = response && typeof response === 'object' ? response : {};
        if (typeof r.html_url === 'string') return r.html_url;
        if (typeof r.webUrl === 'string') return r.webUrl;
        const id = String((ref && ref.id) ?? r.id ?? '');
        return prUrl && /^\d+$/.test(id) ? `${prUrl}#issuecomment-${id}` : null;
    },
    // Text limits: GitHub rejects a PR body or comment over 65536 characters
    // (422 "body is too long"); 60000 keeps a margin under it.
    descriptionMaxLength: 60000,
    commentMaxLength: 60000,
});

export default GitHubVCS;
