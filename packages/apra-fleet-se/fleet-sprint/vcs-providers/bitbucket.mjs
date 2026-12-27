/**
 * BitbucketVCS -- the Bitbucket provider entry (apra-fleet-647.1.5.1).
 *
 * Registered so Bitbucket is a first-class member of the SAME registry that
 * drives classifyFailure(), resolveProvider() and buildVcsCommand() --
 * before this file existed, 'bitbucket' was only a name-keyed entry in
 * vcs-module.mjs's now-deleted BUILDERS/DEFAULT_AUTH_MODES tables, which a
 * new provider had to also edit.
 *
 * No auth-mode axis of its own (Bitbucket authenticates via a single
 * Atlassian API token field at provision_vcs_auth time, same as Azure DevOps --
 * see ./azure-devops.mjs). Declaring `defaultAuthMode` (even as `null`) is
 * what makes 'bitbucket' part of resolveProvider()'s known vocabulary -- see
 * ./index.mjs's isAuthBackend().
 *
 * Bitbucket Cloud PR support (adapted from PR #513): create/find/update
 * pull-request builders + response dialect below, and capabilitiesForHost()
 * returning {canOpenPullRequest: true}, mirroring github.mjs and
 * azure-devops.mjs (see ./index.mjs's REQUIRED EXPORT SHAPE: a host never
 * ADVERTISES a pull request it cannot actually deliver). Bitbucket Cloud
 * only -- a Data Center install has an arbitrary host and stays generic-git.
 *
 * Extends GenericGitVCS for stderr classification (Bitbucket speaks plain
 * git-over-HTTPS/SSH; it had no vendor-specific auth literal in the parity
 * corpus before apra-fleet-417.6 -- see generic-git.mjs's own header note on
 * what belongs portable vs. vendor-specific).
 *
 * apra-fleet-417.6: 'remote: Invalid or expired app password.' is
 * Bitbucket's own literal for a dead/rotated (legacy) app password, reached
 * without git's generic "fatal: Authentication failed" tail (e.g. over a
 * transport that does not append it). The text says "expired" outright, and
 * re-provisioning a fresh credential (an API token) is the fix, so AUTH_EXPIRED
 * (contrast Azure DevOps' TF401019, which is AUTH_DENIED -- see
 * ./azure-devops.mjs -- because re-minting the same credential there cannot
 * help).
 *
 * ASCII only.
 */

import { VCS_FAILURE_KINDS as K } from '../errors.mjs';
import { shQuote, curlBinary, assertToken, jsonBodyFromFile } from './shell-helpers.mjs';

const AUTH_EXPIRED = [
    /Invalid or expired app password/i,
];

/** Bitbucket Cloud's own hosts, ANCHORED (never a substring test -- the same
 *  reasoning as ./azure-devops.mjs's HOST_RE, and unlike GitHub Enterprise
 *  Server which has no fixed domain):
 *    - bitbucket.org        https and ssh remotes
 *    - www.bitbucket.org    the www alias (bitbucket.org redirects it, and a
 *                           remote copy-pasted from a browser address bar can
 *                           carry it)
 *    - altssh.bitbucket.org the alternate-port ssh host
 *  A self-hosted Bitbucket Data Center install has an arbitrary domain and is
 *  deliberately left to GenericGitVCS's catch-all rather than guessed at.
 *
 *  apra-fleet-5oo: declaring this makes resolveVcsProviderForHost() name
 *  'bitbucket' for a Bitbucket remote, which is what lets runner.js's
 *  dispatch-time VCS-provider fallback detect it. VCSModule.capabilities()
 *  now reports canOpenPullRequest:true via this provider's capabilitiesForHost
 *  (apra-fleet-qeq1.4), allowing the Publish PR phase to dispatch the builder.
 *
 *  Kept character-for-character in step with
 *  src/utils/vcs-provider-detect.ts's BITBUCKET_HOST_RE -- the two halves of
 *  the same decision must never disagree about who owns a host. */
const HOST_RE = /^(?:www\.|altssh\.|ssh\.)?bitbucket\.org$/i;

function matchesHost(host) {
    return typeof host === 'string' && HOST_RE.test(host.trim());
}

/** Every host this provider matches can open a PR via the REST call
 *  buildBitbucketCreatePrCommand() builds -- bitbucket.org and its aliases
 *  all speak the same `/repositories/{workspace}/{repo}/pullrequests` shape. */
function capabilitiesForHost(_host) {
    return { canOpenPullRequest: true };
}

/** Split a remote URL into { host, path } for BOTH shapes git speaks: a real
 *  scheme'd URL (https, with optional userinfo and port) and the scp-like
 *  shorthand `git@host:path` that `new URL()` cannot parse at all. Mirrors
 *  ./azure-devops.mjs's splitRemote(). */
function splitRemote(url) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
        let parsed;
        try {
            parsed = new URL(url);
        } catch {
            return null;
        }
        if (!parsed.hostname) return null;
        return { host: parsed.hostname.toLowerCase(), path: parsed.pathname };
    }
    const scp = /^(?:[^@\s/]+@)?([^:\s/]+):(.*)$/.exec(url);
    if (!scp) return null;
    return { host: scp[1].toLowerCase(), path: `/${scp[2]}` };
}

/** Split `path` into non-empty segments with any trailing '.git' stripped off
 *  the last one. Bitbucket workspace/repo slugs are not percent-encoded in
 *  practice (unlike Azure DevOps project names), so no decode step is needed
 *  here. */
function pathSegments(path) {
    const raw = String(path).split('/').filter((part) => part !== '');
    if (raw.length === 0) return raw;
    raw[raw.length - 1] = raw[raw.length - 1].replace(/\.git$/i, '');
    return raw;
}

function makeRef(workspace, repo) {
    if (!workspace || !repo) return null;
    return {
        workspace,
        repo,
        canonical: `${workspace}/${repo}`,
    };
}

/**
 * Parse a Bitbucket git remote URL into its { workspace, repo, canonical }
 * coordinates -- the identity every Bitbucket REST call needs
 * (https://api.bitbucket.org/2.0/repositories/{workspace}/{repo}/...).
 *
 * Recognized shapes:
 *   git@bitbucket.org:WORKSPACE/REPO[.git]
 *   https://[user@]bitbucket.org/WORKSPACE/REPO[.git][/]
 *   ssh://git@altssh.bitbucket.org[:22]/WORKSPACE/REPO[.git]
 *   git@ssh.bitbucket.org:WORKSPACE/REPO[.git] and ssh://git@ssh.bitbucket.org/WORKSPACE/REPO[.git]
 *
 * NEVER throws and NEVER partially guesses: anything that is not one of the
 * shapes above -- including a non-Bitbucket host and a lookalike like
 * `bitbucket.org.evil.example` -- returns null, so the caller can raise its
 * own typed ERROR naming the expected shape (repoRefHint) instead of
 * proceeding with half-parsed coordinates.
 *
 * @param {unknown} remoteUrl
 * @returns {{ workspace: string, repo: string, canonical: string }|null}
 */
function parseRepoRef(remoteUrl) {
    if (typeof remoteUrl !== 'string') return null;
    const url = remoteUrl.trim();
    if (!url) return null;

    const split = splitRemote(url);
    if (!split || !matchesHost(split.host)) return null;

    const segments = pathSegments(split.path);
    if (segments.length !== 2) return null;

    return makeRef(segments[0], segments[1]);
}

/** The remote shape parseRepoRef() expects, quoted into every
 *  operator-facing remedy this module produces -- the modern form an
 *  operator copies out of Bitbucket's "Clone" dialog. */
const REPO_REF_HINT = 'git@bitbucket.org:WORKSPACE/REPO.git, git@ssh.bitbucket.org:WORKSPACE/REPO.git or https://bitbucket.org/WORKSPACE/REPO.git';

// ---------------------------------------------------------------------------
// Provisioning (apra-fleet-qeq1.9)
// ---------------------------------------------------------------------------
//
// WHY THIS PROVIDER NEEDS A HOOK AT ALL, and why its two git-access levels
// answer differently. The shared caller's default argument shape
// (`git_access` + a `repos` allowlist) is GitHub-App vocabulary; Bitbucket
// has no App/installation model, so provision_vcs_auth's Bitbucket path
// instead requires TWO fields -- `api_token` and `workspace` (see
// src/services/vcs/bitbucket.ts's buildCredentials) -- neither of which the
// default shape sends. Sending the default shape dispatches a call with no
// `api_token` at all, which trips that path's `missingCredential` hook and
// opens an OUT-OF-BAND operator prompt in the middle of an unattended
// sprint. Every branch below exists to make that unreachable.
//
// What the orchestrator CAN supply (everything required):
//   workspace   parseRepoRef() above derives it from the member's own remote.
//   api_token   as a `{{secret.NAME}}` PLACEHOLDER, never a value:
//               provision_vcs_auth resolves that placeholder hub-side.
//               Same secret transport ./azure-devops.mjs documents; the
//               orchestrator process never holds, logs or transports the
//               plaintext.
//
// Hence the split:
//
//   git_access 'push+pr' (the JUST-IN-TIME re-provision both PR-raising call
//       sites run immediately before dispatching create-pull-request) ->
//       SKIP. That re-provision exists to WIDEN a GitHub App token's scope
//       for the duration of one PR call. A Bitbucket API token has no
//       scope axis to widen -- it carries whatever scopes it was minted with
//       -- and cannot be re-assembled here anyway, so the step is both
//       impossible and unnecessary. Skipping it leaves the operator-deployed
//       credential in place, which is exactly what the PR dispatch goes on to
//       read server-side (vcs_credential_exec's {{vcs_token_inline}}
//       placeholder). Without this the PR is never even
//       attempted: the re-provision runs FIRST and its failure short-circuits
//       the whole call.
//
//   any other git_access (the shared preflight / reactive self-heal paths) ->
//       send the complete argument set (workspace + api_token placeholder);
//       a missing secret is a typed error naming the credential-store entry,
//       never an out-of-band prompt.
//
// A remote whose workspace cannot be derived is a typed `error` on every
// path: that is a real, actionable misconfiguration, not something to guess
// past. (A MALFORMED bitbucket.org remote is already rejected upstream by
// parseRepoScopeFromRemoteUrl; the branch below is reached when the remote
// could not be READ at all, which is a different cause and must be worded as
// one.)

/** Credential-store entry name this hook references for the `api_token`
 *  field, mirroring ./azure-devops.mjs's DEFAULT_PAT_SECRET convention of
 *  naming the entry after the provision_vcs_auth field it feeds. Deliberately
 *  does NOT honour ctx.secretName: that value is threaded from a sprint
 *  argument scoped to Azure DevOps' PAT, so consuming it here would point
 *  Bitbucket at another provider's secret. */
const DEFAULT_API_TOKEN_SECRET = 'bitbucket_api_token';

/** Remedy text for a Bitbucket auth failure, surfaced through the generic
 *  `authRemedy` descriptor field (below) so the shared self-heal and the
 *  PR-raising degrade path print it without a provider-name conditional of
 *  their own. Names the ONLY fix: deploy the credential out of band, because
 *  the fleet cannot assemble one. No secret VALUE appears here or anywhere
 *  else -- the token is always a credential-store name or a placeholder. */
/** The git username provision_vcs_auth writes into a Bitbucket helper today
 *  (src/services/vcs/bitbucket.ts BITBUCKET_TOKEN_USERNAME): the provider's
 *  PREFERRED value, not a validity rule. A helper written by an earlier
 *  provision_vcs_auth carries the account login instead and still works with
 *  an API token, so the VCS preflight judges the credential by whether its
 *  git and REST channels work and reports a different username as one WARN
 *  (re-provision to normalise), never as a failure. */
const TOKEN_USERNAME = 'x-bitbucket-api-token-auth';

/** The four scopes an Atlassian API token needs for everything the sprint
 *  does against Bitbucket (clone/push, find/create/update a PR). */
const REQUIRED_TOKEN_SCOPES = 'read:repository:bitbucket, write:repository:bitbucket, '
    + 'read:pullrequest:bitbucket and write:pullrequest:bitbucket';

/** The actionable one-liner, worded for a member/workspace when known. */
function provisionCommandLine(member, workspace) {
    return `provision_vcs_auth member_name=${member || 'MEMBER'} provider=bitbucket `
        + `workspace=${workspace || 'WORKSPACE'} api_token={{secret.${DEFAULT_API_TOKEN_SECRET}}}`;
}

/** Long-form background for the remedy -- everything after the one-line fix.
 *  Kept separate so a context-aware remedy (credentialRemedy below) can lead
 *  with its own member-specific fix line and still carry the same detail. */
const AUTH_REMEDY_DETAIL =
    'Bitbucket credentials cannot be minted by the fleet: an operator creates '
    + 'an Atlassian API token at '
    + 'https://id.atlassian.com/manage-profile/security/api-tokens ("Create API '
    + 'token with scopes", app Bitbucket, scopes read:repository:bitbucket, '
    + 'write:repository:bitbucket, read:pullrequest:bitbucket and '
    + 'write:pullrequest:bitbucket), stores it with '
    + `credential_store_set name=${DEFAULT_API_TOKEN_SECRET}, then runs provision_vcs_auth `
    + 'member_name=MEMBER provider=bitbucket '
    + `workspace=WORKSPACE api_token={{secret.${DEFAULT_API_TOKEN_SECRET}}}. `
    + 'Bitbucket app passwords are deprecated: replace an existing one with an '
    + 'API token the same way. Two cautions: (1) a member holds ONE VCS '
    + 'credential, so provisioning Bitbucket on a backlog member already '
    + 'provisioned for another provider (e.g. GitHub) replaces that credential '
    + '-- use a backlog member dedicated to Bitbucket; (2) the sprint never '
    + 'provisions a LOCAL member (the host operator\'s own credential stays '
    + 'untouched); provision_vcs_auth writes a fleet-owned per-member helper '
    + 'that only fleet dispatches use, so run it by hand for a local member, '
    + 'or keep the local member on SSH (Atlassian is moving '
    + 'git-over-SSH to ssh.bitbucket.org: use '
    + 'git@ssh.bitbucket.org:WORKSPACE/REPO.git for SSH remotes). A helper written by '
    + 'an earlier provision_vcs_auth may carry the account login as its username; '
    + 'it still works, so the preflight only warns -- re-provision once to '
    + 'normalise it to x-bitbucket-api-token-auth. '
    + 'Without a deployed '
    + 'credential the sprint still completes: no PR is opened and target '
    + 'issues are closed directly on PASS.';

/** The generic remedy (no member/workspace/store knowledge): the actionable
 *  line FIRST, then the background. */
const AUTH_REMEDY_HINT = 'Fix: store an Atlassian API token with '
    + `credential_store_set name=${DEFAULT_API_TOKEN_SECRET}, then run `
    + `${provisionCommandLine()}. ${AUTH_REMEDY_DETAIL}`;

/**
 * The remedy for a Bitbucket credential that was refused, worded for what
 * the caller actually knows. Leads with ONE actionable line:
 *   - the credential store HAS `bitbucket_api_token` -> re-provision the
 *     member from it (exact provision_vcs_auth line). Never tells the
 *     operator to create a new token: the token they need is already stored,
 *     and the deployed helper is what is wrong (e.g. a repository access
 *     token, or a helper that no longer authenticates).
 *   - no such entry (or the store could not be read) -> store a token, then
 *     the same provision line, followed by the long creation guidance.
 * `local` true/false/undefined words the host-helper caution for a local,
 * remote or unknown member type. ASCII only; secrets appear only as the
 * {{secret.NAME}} placeholder.
 *
 * @param {{ availableSecrets?: string[]|null, unavailableSecrets?: Object<string, string>, memberName?: string,
 *           workspace?: string, repoRef?: { workspace?: string }|null,
 *           repo?: string, local?: boolean }} [ctx]
 * @returns {string}
 */
function credentialRemedy(ctx = {}) {
    const member = ctx.memberName || 'MEMBER';
    const workspace = workspaceFromCtx(ctx) || 'WORKSPACE';
    const line = provisionCommandLine(member, workspace);
    const helperNote = ctx.local === true
        ? ' (this member is LOCAL, so the sprint never runs it for you: run it by hand; it writes the fleet-owned per-member helper only fleet dispatches use and leaves the host\'s own git credential untouched)'
        : '';
    const stored = Array.isArray(ctx.availableSecrets) && ctx.availableSecrets.includes(DEFAULT_API_TOKEN_SECRET);
    if (stored) {
        return `Fix: re-provision member '${member}' from the stored ${DEFAULT_API_TOKEN_SECRET}: ${line}${helperNote}. `
            + `That entry must carry ${REQUIRED_TOKEN_SCOPES}; if the refused credential IS that stored entry, `
            + `update the ${DEFAULT_API_TOKEN_SECRET} entry (credential_store_set) to a token with those scopes before re-provisioning.`;
    }
    const unusable = ctx.unavailableSecrets?.[DEFAULT_API_TOKEN_SECRET];
    if (unusable) return `Fix: the stored secret ${DEFAULT_API_TOKEN_SECRET} cannot be used now: ${unusable}. Once it can, run ${line}${helperNote}.`;
    const why = Array.isArray(ctx.availableSecrets)
        ? `the credential store has no ${DEFAULT_API_TOKEN_SECRET} entry`
        : `the credential store could not be read to look for ${DEFAULT_API_TOKEN_SECRET}`;
    return `Fix: ${why}; store an Atlassian API token with credential_store_set name=${DEFAULT_API_TOKEN_SECRET}, `
        + `then run ${line}${helperNote}. ${AUTH_REMEDY_DETAIL}`;
}

function workspaceFromCtx(ctx) {
    if (ctx && typeof ctx.workspace === 'string' && ctx.workspace.trim()) return ctx.workspace.trim();
    if (ctx && ctx.repoRef && typeof ctx.repoRef.workspace === 'string' && ctx.repoRef.workspace.trim()) return ctx.repoRef.workspace.trim();
    if (ctx && typeof ctx.repo === 'string' && ctx.repo.includes('/')) return ctx.repo.split('/')[0].trim();
    return '';
}

function repoFromCtx(ctx) {
    if (ctx && ctx.repoRef && typeof ctx.repoRef.repo === 'string' && ctx.repoRef.repo.trim()) return ctx.repoRef.repo.trim();
    if (ctx && typeof ctx.repo === 'string' && ctx.repo.includes('/')) return ctx.repo.split('/').slice(1).join('/').trim();
    return '';
}

const authRemedy = Object.freeze({
    // An API token is created by a human against an Atlassian identity;
    // nothing server-side can re-mint one. Same answer ./azure-devops.mjs
    // gives for its PATs, and what makes the shared self-heal print the hint
    // above BEFORE it attempts a re-provision that cannot help.
    serverSideReMintable: false,
    hint: AUTH_REMEDY_HINT,
});

/** Printable-ASCII, length-capped copy of a value read off a response (a
 *  header or a body field): it is quoted into an operator-facing log line. */
function asciiField(value, max = 200) {
    return String(value == null ? '' : value).replace(/[^\x20-\x7e]+/g, ' ').trim().slice(0, max);
}

/** Case-insensitive header lookup over the `{ lowercased-name: value }` map
 *  parseVcsCurlOutput builds from curl's `-D -` dump. */
function headerValue(headers, name) {
    if (!headers || typeof headers !== 'object') return '';
    const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
    return key ? asciiField(headers[key]) : '';
}

/** Bitbucket's error.detail.required / .granted: an array of scope names
 *  (or, defensively, a comma/space separated string). */
function scopeList(value) {
    const raw = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(/[\s,]+/) : []);
    return raw.map((s) => asciiField(s, 80)).filter(Boolean).slice(0, 20);
}

/**
 * The credential-and-scope facts Bitbucket returns with a refusal, read off
 * the X-Credential-Type / X-OAuth-Scopes response headers and the body's
 * error.detail.{required,granted}. Every field is '' / [] when absent.
 */
function refusalFacts(ctx) {
    const detail = ctx && ctx.body && ctx.body.error && typeof ctx.body.error === 'object' ? ctx.body.error.detail : null;
    return {
        type: headerValue(ctx && ctx.headers, 'x-credential-type'),
        oauthScopes: headerValue(ctx && ctx.headers, 'x-oauth-scopes'),
        required: scopeList(detail && typeof detail === 'object' ? detail.required : null),
        granted: scopeList(detail && typeof detail === 'object' ? detail.granted : null),
    };
}

/** Diagnosis text for a 401/403/404 refusal. Says "API token" ONLY when the
 *  response says the credential IS one (X-Credential-Type api_token); an
 *  absent header is worded as an unknown credential type, never assumed. */
function describeRefusal(status, ctx) {
    const facts = refusalFacts(ctx);
    const subject = facts.type === 'api_token'
        ? 'the Bitbucket API token (X-Credential-Type api_token)'
        : facts.type
            ? `the Bitbucket credential of type ${facts.type} (X-Credential-Type)`
            : 'the Bitbucket credential (type unknown: the response carried no X-Credential-Type header)';
    const notDeployed = facts.type && facts.type !== 'api_token'
        ? `; a ${facts.type} is not the Atlassian API token provision_vcs_auth deploys, so the helper was written by something else`
        : '';
    const scopes = [
        facts.required.length ? `required: ${facts.required.join(', ')}` : '',
        facts.granted.length ? `granted: ${facts.granted.join(', ')}` : '',
        facts.oauthScopes ? `X-OAuth-Scopes: ${facts.oauthScopes}` : '',
    ].filter(Boolean).join('; ');
    const scopeTail = scopes ? ` (${scopes})` : '';
    const ws = workspaceFromCtx(ctx);
    const repo = repoFromCtx(ctx);
    const target = ws && repo ? `repository ${ws}/${repo}` : 'the repository';
    if (status === 401) {
        return `${subject} was rejected (HTTP 401): it is expired, revoked or not a valid Bitbucket credential${scopeTail}${notDeployed}.`;
    }
    if (status === 404) {
        return `${subject} cannot see ${target} (HTTP 404): it was issued for a different repository or workspace, or has no read access to this one${scopeTail}${notDeployed}.`;
    }
    // 403
    const needs = facts.required.length || facts.type ? '' : `; an API token needs ${REQUIRED_TOKEN_SCOPES}`;
    return `${subject} is missing a required scope (HTTP 403)${scopeTail}${notDeployed}${needs}.`;
}

/**
 * Explain a Bitbucket REST HTTP failure the way an operator can act on it --
 * the OPTIONAL `httpFailureHint` provider hook (see ./index.mjs).
 *
 * Two call shapes:
 *   httpFailureHint(status)  legacy: returns a diagnosis string ('' when the
 *       status has none). No headers, so the credential type is unknown.
 *   httpFailureHint({ status, body, headers, availableSecrets, memberName,
 *       workspace|repoRef|repo, local })  returns { hint, remedy }:
 *       `hint` diagnoses the refusal from the response itself (credential
 *       type from X-Credential-Type, error.detail.required/granted,
 *       X-OAuth-Scopes); `remedy` is the member-specific fix
 *       (credentialRemedy above) that REPLACES the generic authRemedy.hint
 *       for this failure. Both '' for a status with nothing to say.
 *
 * 410: Atlassian retired app passwords (CHANGE-3222). 401/403/404: a refused
 * credential (see describeRefusal). Anything else: nothing. No header value
 * or body field is quoted except as sanitized ASCII, and none of them can
 * carry the request's Authorization header (curl's `-D -` dumps RESPONSE
 * headers only).
 *
 * @param {number|null|undefined|object} statusOrCtx
 * @returns {string|{ hint: string, remedy: string }}
 */
function httpFailureHint(statusOrCtx) {
    const withCtx = statusOrCtx !== null && typeof statusOrCtx === 'object';
    const ctx = withCtx ? statusOrCtx : { status: statusOrCtx };
    const { status } = ctx;
    let hint = '';
    if (status === 410) {
        hint = 'Bitbucket app passwords have been retired (Atlassian CHANGE-3222); '
            + 'replace the app password with an Atlassian API token stored as '
            + `${DEFAULT_API_TOKEN_SECRET}.`;
    } else if (status === 403 || (withCtx && (status === 401 || status === 404))) {
        hint = describeRefusal(status, ctx);
    }
    if (!withCtx) return hint;
    return { hint, remedy: hint ? credentialRemedy(ctx) : '' };
}

/**
 * Build the provision_vcs_auth arguments for a Bitbucket member -- the
 * OPTIONAL descriptor hook described in ./index.mjs's REQUIRED EXPORT SHAPE.
 * See the section header above for the full reasoning behind each branch.
 *
 * @param {{ base: object, repoRef: ({ workspace: string }|null|undefined),
 *           availableSecrets: string[]|null, unavailableSecrets?: Object<string, string>, remoteUrl?: string,
 *           remoteReadError?: string|null }} ctx
 * @returns {{ args: object, note?: string }|{ skip: true, note?: string }|{ error: string }}
 */
function buildProvisionArgs(ctx) {
    const { base = {}, repoRef, availableSecrets, unavailableSecrets, remoteUrl, remoteReadError } = ctx || {};
    const workspace = repoRef && typeof repoRef.workspace === 'string' ? repoRef.workspace.trim() : '';
    if (!workspace) {
        const raw = typeof remoteUrl === 'string' ? remoteUrl.trim() : '';
        const why = remoteReadError
            ? `the member's git remote could not be read (${remoteReadError})`
            : raw
                ? `the member's git remote '${raw}' is not a recognized Bitbucket repository URL`
                : "no workspace could be derived from the member's git remote";
        return {
            error: `ERROR: cannot provision Bitbucket auth for member '${base.member_name}': ${why}; expected a remote of the shape ${REPO_REF_HINT}`,
        };
    }

    if (base.git_access === 'push+pr') {
        return {
            skip: true,
            note: `member '${base.member_name}' is on Bitbucket, whose credential has no just-in-time scope axis to widen and cannot be re-assembled by the fleet; keeping the credential already deployed for workspace '${workspace}' and going straight to the pull-request call`,
        };
    }

    const name = DEFAULT_API_TOKEN_SECRET;
    if (unavailableSecrets?.[name]) {
        return { error: `ERROR: cannot provision Bitbucket auth for member '${base.member_name}': the stored secret '${name}' cannot be used now: ${unavailableSecrets[name]}` };
    }
    if (Array.isArray(availableSecrets) && !availableSecrets.includes(name)) {
        return {
            error: `ERROR: cannot provision Bitbucket auth for member '${base.member_name}': the credential store has no entry named '${name}'. ${AUTH_REMEDY_HINT}`,
        };
    }

    return {
        args: {
            member_name: base.member_name,
            provider: base.provider,
            git_access: base.git_access,
            ...(base.repos ? { repos: base.repos } : {}),
            workspace,
            // Placeholder, NOT a value -- resolved hub-side. Always present,
            // so provision_vcs_auth's missing-api_token out-of-band prompt is
            // unreachable from this path.
            api_token: `{{secret.${name}}}`,
        },
        note: `member '${base.member_name}' is on Bitbucket: providing workspace '${workspace}' and the '${name}' credential-store token placeholder.`,
    };
}

// ---------------------------------------------------------------------------
// REST command builder (apra-fleet-qeq1.3)
// ---------------------------------------------------------------------------
//
// PARAMETER CONTRACT (the shape buildVcsCommand() hands this builder, the
// same convention azure-devops.mjs documents for its own builders):
//
//   provider  'bitbucket'
//   repoRef   OPTIONAL { workspace, repo } -- parseRepoRef()'s own output.
//             Individual workspace/repo params take PRECEDENCE over the
//             matching repoRef field, same rule assertRepoCoords() below
//             applies.
//   workspace/repo  the two coordinates every Bitbucket REST call needs.
//             Both required after the repoRef merge; a missing one is a
//             typed ERROR naming the expected remote shape, never a
//             half-built URL.
//   base/head branch names, GitHub's own vocabulary (see azure-devops.mjs) --
//             Bitbucket's own payload names them source/destination, mapped
//             below.
//   title/body  PR title and description.
//   token     the Atlassian API token. REQUIRED -- assertToken() throws
//             the shared typed ERROR.
//   os/shell  same meaning and same resolution as azure-devops.mjs documents.
//
// AUTH: `-H 'Authorization: Bearer <token>'` -- no username, no email. The
// token appears in `command` ONLY; `logSafeCommand` is built by the SAME
// closure with REDACTED substituted, so no other field can carry it.

/** Same fixed marker github.mjs/azure-devops.mjs use, so a log scrubber/
 *  assertion looking for a redacted VCS command matches identically across
 *  providers. */
const REDACTED = '***REDACTED***';

/** curl's `-D -`: dump the RESPONSE header block to stdout ahead of the body,
 *  so a refusal's X-Credential-Type / X-OAuth-Scopes reach
 *  parseVcsCurlOutput (vcs-auth.mjs) alongside the body and the `-w` status
 *  line. A bare `-` is inert in POSIX sh, Git-for-Windows bash and
 *  PowerShell alike, and works for curl and curl.exe. Response headers only:
 *  the request's Authorization header is never written back. */
const DUMP_RESPONSE_HEADERS = '-D -';

/** Merge a `repoRef` object with any explicit workspace/repo overrides and
 *  require both. Throws the typed ERROR (quoting REPO_REF_HINT) rather than
 *  building a partial URL -- mirrors azure-devops.mjs's assertRepoCoords(). */
function assertRepoCoords(params, action) {
    const ref = (params && typeof params.repoRef === 'object' && params.repoRef) ? params.repoRef : {};
    const pick = (key) => {
        const own = params && params[key] != null ? params[key] : ref[key];
        return String(own ?? '').trim();
    };
    const workspace = pick('workspace');
    const repo = pick('repo');
    const missing = [['workspace', workspace], ['repo', repo]].filter(([, v]) => !v).map(([k]) => k);
    if (missing.length > 0) {
        throw new Error(`ERROR: VCSModule: bitbucket "${action}" needs workspace and repo (missing: ${missing.join(', ')}) -- pass them explicitly or as the repoRef parsed from a remote of the shape ${REPO_REF_HINT}.`);
    }
    const slashed = [['workspace', workspace], ['repo', repo]].filter(([, v]) => v.includes('/'));
    if (slashed.length > 0) {
        throw new Error(`ERROR: VCSModule: bitbucket "${action}" got a '/' inside ${slashed.map(([k]) => k).join(', ')} -- pass the workspace/repo coordinates SEPARATELY, not a combined "workspace/repo" string, per the remote shape ${REPO_REF_HINT}.`);
    }
    return { workspace, repo };
}

/** The workspace/repo REST prefix, each coordinate percent-encoded per
 *  segment (same convention azure-devops.mjs's repoApiBase() follows). */
function repoApiBase({ workspace, repo }) {
    return `https://api.bitbucket.org/2.0/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repo)}`;
}

/**
 * Build the Bitbucket REST "create pull request" curl command.
 * POST https://api.bitbucket.org/2.0/repositories/{workspace}/{repo}/pullrequests
 * -- see https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/#api-repositories-workspace-repo-slug-pullrequests-post
 */
function buildBitbucketCreatePrCommand(params) {
    const { base, head, title, body, token, os, shell, payload_path: payloadPath } = params || {};
    const coords = assertRepoCoords(params, 'create-pull-request');
    const safeToken = assertToken(token);
    if (!base) throw new Error('ERROR: VCSModule: "base" branch is required to build a create-pull-request command.');
    if (!head) throw new Error('ERROR: VCSModule: "head" branch is required to build a create-pull-request command.');
    if (!title) throw new Error('ERROR: VCSModule: "title" is required to build a create-pull-request command.');

    const payload = {
        title,
        source: { branch: { name: head } },
        destination: { branch: { name: base } },
    };
    if (body !== undefined) payload.description = body;
    const payloadJson = JSON.stringify(payload);
    const bodyArg = jsonBodyFromFile(payloadJson, payloadPath, os, shell, 'create-pull-request');
    const url = `${repoApiBase(coords)}/pullrequests`;

    const buildCurl = (authToken) => [
        `${curlBinary(os)} -sS -X POST`,
        `-H ${shQuote(`Authorization: Bearer ${authToken}`, os, shell)}`,
        `-H ${shQuote('Content-Type: application/json', os, shell)}`,
        `-H ${shQuote('Accept: application/json', os, shell)}`,
        bodyArg.arg,
        `-w ${shQuote('\n%{http_code}', os, shell)}`,
        DUMP_RESPONSE_HEADERS,
        url,
    ].join(' ');

    return {
        provider: 'bitbucket',
        action: 'create-pull-request',
        command: buildCurl(safeToken),
        logSafeCommand: buildCurl(REDACTED),
        // The request body, for the caller to stage at payload.path before
        // dispatch (see shell-helpers.mjs jsonBodyFromFile).
        payload: bodyArg.payload,
        // Interpretation contract, same field NAMES github.mjs/
        // azure-devops.mjs use so a consumer reads it generically:
        //   - 2xx           -> success
        //   - anything else -> error
        // NO already-exists status/pattern: Bitbucket's API reference does
        // not document the duplicate source/destination response (POST lists
        // only 201/400/401), and an unverified dialect stays ABSENT rather
        // than guessed. Instead `probeExistingOnFailure` asks the shared
        // caller (vcs-auth.mjs raiseVcsPrForMember) to look up an open PR for
        // head -> base via the find-pull-request builder below on any non-2xx,
        // non-auth create failure, and treat a hit as already-exists.
        interpret: {
            successStatusRange: [200, 299],
            probeExistingOnFailure: true,
        },
    };
}

/** Escape a value for a double-quoted BBQL string literal. */
function bbqlString(value) {
    return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Build the Bitbucket REST "find the open pull request for head -> base"
 * curl command, used on the already-exists path to learn the existing PR's id
 * and current description.
 * GET .../pullrequests?state=OPEN&q=source.branch.name="H" AND destination.branch.name="B"
 * -- see https://developer.atlassian.com/cloud/bitbucket/rest/intro/#filtering
 * The whole BBQL expression is percent-encoded, so no literal double quote
 * reaches the member shell (PowerShell 5.1 strips embedded double quotes from
 * native-exe arguments); the URL carries '&', so it is quoted.
 */
function buildBitbucketFindPrCommand(params) {
    const { base, head, token, os, shell } = params || {};
    const coords = assertRepoCoords(params, 'find-pull-request');
    const safeToken = assertToken(token);
    if (!base) throw new Error('ERROR: VCSModule: "base" branch is required to build a find-pull-request command.');
    if (!head) throw new Error('ERROR: VCSModule: "head" branch is required to build a find-pull-request command.');
    const bbql = `source.branch.name=${bbqlString(head)} AND destination.branch.name=${bbqlString(base)}`;
    // `fields` asks for exactly what the update path needs, so the existing
    // description (which carries the run history) is never left out of a
    // partial list representation, plus the source repository for the
    // fork filter in mapResponse.
    const fields = [
        'values.id', 'values.title', 'values.description', 'values.summary.raw',
        'values.links.html.href', 'values.source.repository.full_name',
    ].join(',');
    const url = `${repoApiBase(coords)}/pullrequests?state=OPEN&q=${encodeURIComponent(bbql)}&fields=${encodeURIComponent(fields)}`;
    const ownFullName = `${coords.workspace}/${coords.repo}`.toLowerCase();

    const buildCurl = (authToken) => [
        `${curlBinary(os)} -sS -X GET`,
        `-H ${shQuote(`Authorization: Bearer ${authToken}`, os, shell)}`,
        `-H ${shQuote('Accept: application/json', os, shell)}`,
        `-w ${shQuote('\n%{http_code}', os, shell)}`,
        DUMP_RESPONSE_HEADERS,
        shQuote(url, os, shell),
    ].join(' ');

    return {
        provider: 'bitbucket',
        action: 'find-pull-request',
        command: buildCurl(safeToken),
        logSafeCommand: buildCurl(REDACTED),
        interpret: { successStatusRange: [200, 299] },
        /** 2xx body ({ values: [...] }) -> [{ id, title, body, url }]. */
        // A PR from a FORK with the same branch name is not this sprint's PR:
        // drop any entry whose source repository is a different repo
        // (compared case-insensitively; an entry without the field is kept).
        mapResponse: (respBody) => {
            const list = respBody && Array.isArray(respBody.values) ? respBody.values : [];
            return list
                .filter((pr) => {
                    const fullName = pr && pr.source && pr.source.repository && pr.source.repository.full_name;
                    return typeof fullName !== 'string' || fullName.toLowerCase() === ownFullName;
                })
                .map(mapBitbucketPull)
                .filter((p) => p.id !== null);
        },
    };
}

/**
 * Build the Bitbucket REST "update a pull request" curl command (title +
 * description). Bitbucket uses PUT (not PATCH) and only open pull requests
 * can be mutated: PUT .../pullrequests/{id} -- see
 * https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/#api-repositories-workspace-repo-slug-pullrequests-pull-request-id-put
 */
function buildBitbucketUpdatePrCommand(params) {
    const { pull_request_id: pullRequestId, title, body, token, os, shell, payload_path: payloadPath } = params || {};
    const coords = assertRepoCoords(params, 'update-pull-request');
    const safeToken = assertToken(token);
    const id = String(pullRequestId ?? '').trim();
    if (!/^\d+$/.test(id)) throw new Error('ERROR: VCSModule: a numeric "pull_request_id" is required to build an update-pull-request command.');
    if (!title) throw new Error('ERROR: VCSModule: "title" is required to build an update-pull-request command.');

    const payload = { title };
    if (body !== undefined) payload.description = body;
    const payloadJson = JSON.stringify(payload);
    const bodyArg = jsonBodyFromFile(payloadJson, payloadPath, os, shell, 'update-pull-request');
    const url = `${repoApiBase(coords)}/pullrequests/${id}`;

    const buildCurl = (authToken) => [
        `${curlBinary(os)} -sS -X PUT`,
        `-H ${shQuote(`Authorization: Bearer ${authToken}`, os, shell)}`,
        `-H ${shQuote('Content-Type: application/json', os, shell)}`,
        `-H ${shQuote('Accept: application/json', os, shell)}`,
        bodyArg.arg,
        `-w ${shQuote('\n%{http_code}', os, shell)}`,
        DUMP_RESPONSE_HEADERS,
        url,
    ].join(' ');

    return {
        provider: 'bitbucket',
        action: 'update-pull-request',
        command: buildCurl(safeToken),
        logSafeCommand: buildCurl(REDACTED),
        // The request body, for the caller to stage at payload.path before
        // dispatch (see shell-helpers.mjs jsonBodyFromFile).
        payload: bodyArg.payload,
        interpret: { successStatusRange: [200, 299] },
        mapResponse: (respBody) => mapBitbucketPull(respBody),
    };
}

// ---------------------------------------------------------------------------
// PR comments: create / list / update / delete (abort annotation and the
// overflow-comment upsert path)
// ---------------------------------------------------------------------------
//
// https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/#api-repositories-workspace-repo-slug-pullrequests-pull-request-id-comments-post
// A comment's text is { content: { raw } }. A listed comment maps to the
// provider-neutral { id, body, ref: { id } }; deleted and inline (code-line)
// comments are skipped. Same Bearer auth, -D - header capture and -w status
// line as the PR builders above.

/** The numeric PR id every comment action's URL carries. */
function assertPullRequestId(params, action) {
    const id = String((params && params.pull_request_id) ?? '').trim();
    if (!/^\d+$/.test(id)) throw new Error(`ERROR: VCSModule: a numeric "pull_request_id" is required to build a bitbucket ${action} command.`);
    return id;
}

/** The numeric comment id from a `comment_ref` ({ id }) a list mapping returned. */
function assertCommentId(ref, action) {
    const id = String((ref && ref.id) ?? '').trim();
    if (!/^\d+$/.test(id)) throw new Error(`ERROR: VCSModule: a "comment_ref" with a numeric id (from list-comments) is required to build a bitbucket ${action} command.`);
    return id;
}

/** One Bitbucket comment curl: METHOD url, optional staged JSON body. */
function bitbucketCommentCurl(method, url, authToken, os, shell, bodyArg) {
    return [
        `${curlBinary(os)} -sS -X ${method}`,
        `-H ${shQuote(`Authorization: Bearer ${authToken}`, os, shell)}`,
        ...(bodyArg ? [`-H ${shQuote('Content-Type: application/json', os, shell)}`] : []),
        `-H ${shQuote('Accept: application/json', os, shell)}`,
        ...(bodyArg ? [bodyArg.arg] : []),
        `-w ${shQuote('\n%{http_code}', os, shell)}`,
        DUMP_RESPONSE_HEADERS,
        shQuote(url, os, shell),
    ].join(' ');
}

/** POST .../pullrequests/{id}/comments with { content: { raw } }. */
function buildBitbucketCommentCommand(params) {
    const { token, os, shell, body, payload_path: payloadPath } = params || {};
    const coords = assertRepoCoords(params, 'comment');
    const safeToken = assertToken(token);
    const prId = assertPullRequestId(params, 'comment');
    if (!body) throw new Error('ERROR: VCSModule: "body" is required to build a comment command.');
    const bodyArg = jsonBodyFromFile(JSON.stringify({ content: { raw: body } }), payloadPath, os, shell, 'comment');
    const url = `${repoApiBase(coords)}/pullrequests/${prId}/comments`;
    return {
        provider: 'bitbucket',
        action: 'comment',
        command: bitbucketCommentCurl('POST', url, safeToken, os, shell, bodyArg),
        logSafeCommand: bitbucketCommentCurl('POST', url, REDACTED, os, shell, bodyArg),
        payload: bodyArg.payload,
        interpret: { successStatusRange: [200, 299] },
    };
}

/** GET .../pullrequests/{id}/comments?pagelen=100&fields=...
 *  `params.page_url` (the previous page's `next`, accepted only when it is
 *  under this PR's comments endpoint) selects a later page; the returned
 *  `nextPage(respBody)` answers { page_url } for the following page or null. */
function buildBitbucketListCommentsCommand(params) {
    const { token, os, shell } = params || {};
    const coords = assertRepoCoords(params, 'list-comments');
    const safeToken = assertToken(token);
    const prId = assertPullRequestId(params, 'list-comments');
    const fields = ['next', 'values.id', 'values.content.raw', 'values.deleted', 'values.inline', 'values.links.html.href'].join(',');
    const commentsBase = `${repoApiBase(coords)}/pullrequests/${prId}/comments`;
    const isOwnPage = (u) => typeof u === 'string' && u.startsWith(`${commentsBase}?`) && !/[\s'"`\\]/.test(u);
    const url = isOwnPage(params.page_url)
        ? params.page_url
        : `${commentsBase}?pagelen=100&fields=${encodeURIComponent(fields)}`;
    return {
        provider: 'bitbucket',
        action: 'list-comments',
        command: bitbucketCommentCurl('GET', url, safeToken, os, shell, null),
        logSafeCommand: bitbucketCommentCurl('GET', url, REDACTED, os, shell, null),
        interpret: { successStatusRange: [200, 299] },
        nextPage: (respBody) => (respBody && isOwnPage(respBody.next) ? { page_url: respBody.next } : null),
        /** 2xx body ({ values: [...] }) -> [{ id, body, ref: { id }, webUrl? }] (webUrl: links.html.href). */
        mapResponse: (respBody) => (respBody && Array.isArray(respBody.values) ? respBody.values : [])
            .filter((c) => c && Number.isInteger(c.id) && c.deleted !== true && !c.inline)
            .map((c) => ({
                id: String(c.id),
                body: c.content && typeof c.content.raw === 'string' ? c.content.raw : '',
                ref: { id: c.id },
                ...(c.links && c.links.html && typeof c.links.html.href === 'string' ? { webUrl: c.links.html.href } : {}),
            })),
    };
}

/** PUT .../pullrequests/{id}/comments/{comment_id} with { content: { raw } }. */
function buildBitbucketUpdateCommentCommand(params) {
    const { token, os, shell, body, comment_ref: ref, payload_path: payloadPath } = params || {};
    const coords = assertRepoCoords(params, 'update-comment');
    const safeToken = assertToken(token);
    const prId = assertPullRequestId(params, 'update-comment');
    const commentId = assertCommentId(ref, 'update-comment');
    if (typeof body !== 'string') throw new Error('ERROR: VCSModule: "body" (a string; empty is allowed) is required to build an update-comment command.');
    const bodyArg = jsonBodyFromFile(JSON.stringify({ content: { raw: body } }), payloadPath, os, shell, 'update-comment');
    const url = `${repoApiBase(coords)}/pullrequests/${prId}/comments/${commentId}`;
    return {
        provider: 'bitbucket',
        action: 'update-comment',
        command: bitbucketCommentCurl('PUT', url, safeToken, os, shell, bodyArg),
        logSafeCommand: bitbucketCommentCurl('PUT', url, REDACTED, os, shell, bodyArg),
        payload: bodyArg.payload,
        interpret: { successStatusRange: [200, 299] },
    };
}

/** DELETE .../pullrequests/{id}/comments/{comment_id} (204 on success). */
function buildBitbucketDeleteCommentCommand(params) {
    const { token, os, shell, comment_ref: ref } = params || {};
    const coords = assertRepoCoords(params, 'delete-comment');
    const safeToken = assertToken(token);
    const prId = assertPullRequestId(params, 'delete-comment');
    const commentId = assertCommentId(ref, 'delete-comment');
    const url = `${repoApiBase(coords)}/pullrequests/${prId}/comments/${commentId}`;
    return {
        provider: 'bitbucket',
        action: 'delete-comment',
        command: bitbucketCommentCurl('DELETE', url, safeToken, os, shell, null),
        logSafeCommand: bitbucketCommentCurl('DELETE', url, REDACTED, os, shell, null),
        interpret: { successStatusRange: [200, 299] },
    };
}

/**
 * Build the preflight's REST credential probe: GET
 * .../repositories/{workspace}/{repo}/pullrequests?pagelen=1 -- the
 * cheapest call that needs exactly what Publish PR will need (repository
 * visibility plus read:pullrequest), sent with the SAME labelled credential
 * the PR path reads (the caller passes the {{vcs_token_inline}} placeholder
 * and dispatches through vcs_credential_exec). `git ls-remote` alone cannot
 * prove this: it goes through the host's whole git credential helper chain,
 * where another helper can answer for a fleet helper that is broken.
 * Same Bearer auth, -D - header capture and -w status line as the PR
 * builders, so a refusal parses into the same { status, body, headers }
 * httpFailureHint diagnoses.
 */
function buildBitbucketCredentialProbeCommand(params) {
    const { token, os, shell } = params || {};
    const coords = assertRepoCoords(params, 'credential-probe');
    const safeToken = assertToken(token);
    const url = `${repoApiBase(coords)}/pullrequests?pagelen=1`;
    const buildCurl = (authToken) => [
        `${curlBinary(os)} -sS -X GET`,
        `-H ${shQuote(`Authorization: Bearer ${authToken}`, os, shell)}`,
        `-H ${shQuote('Accept: application/json', os, shell)}`,
        `-w ${shQuote('\n%{http_code}', os, shell)}`,
        DUMP_RESPONSE_HEADERS,
        shQuote(url, os, shell),
    ].join(' ');
    return {
        provider: 'bitbucket',
        action: 'credential-probe',
        command: buildCurl(safeToken),
        logSafeCommand: buildCurl(REDACTED),
        interpret: { successStatusRange: [200, 299] },
    };
}

/** The OPTIONAL `credentialProbe` descriptor field (see ./index.mjs): what
 *  the VCS preflight checks on the labelled credential (PR channel), next to
 *  git ls-remote through only that labelled helper (git channel).
 *    build             the REST probe command builder above
 *    expectedUsername  the PREFERRED username= line; a different one is one
 *                      WARN, never a failure
 *    remedy(ctx)       the member-specific fix, worded by credential store
 *                      contents (credentialRemedy above) */
const credentialProbe = Object.freeze({
    build: buildBitbucketCredentialProbeCommand,
    expectedUsername: TOKEN_USERNAME,
    remedy: credentialRemedy,
});

// ---------------------------------------------------------------------------
// Pull-request RESPONSE mapping (apra-fleet-qeq1.3)
// ---------------------------------------------------------------------------
//
// Bitbucket's create-pull-request 2xx body speaks a THIRD dialect: the
// numeric id is flat at `id` (like Azure DevOps' `pullRequestId` is flat, but
// named differently), while the browsable web URL is NESTED at
// `links.html.href` -- contrast github.mjs, which reads a flat `html_url`.

const PR_ID_FIELD = 'id';

/** Map a Bitbucket create-pull-request response body to { id, url }. Reads
 *  the DECLARED id field above and walks the nested links.html.href path;
 *  either a missing id or a missing/malformed nested path degrades to `null`
 *  rather than throwing, so an otherwise successful PR is never turned into
 *  a crash. `ctx` is unused -- Bitbucket's body already carries the
 *  browsable URL, so there is nothing to construct (contrast
 *  azure-devops.mjs). */
function mapPullRequestResponse(body, _ctx) {
    const source = (body && typeof body === 'object') ? body : {};
    const rawId = source[PR_ID_FIELD];
    let id = null;
    if (typeof rawId === 'number' && Number.isFinite(rawId)) id = rawId;
    else if (typeof rawId === 'string' && /^\d+$/.test(rawId.trim())) id = Number(rawId.trim());
    const rawUrl = source.links && typeof source.links === 'object'
        && source.links.html && typeof source.links.html === 'object'
        ? source.links.html.href
        : null;
    return { id, url: typeof rawUrl === 'string' ? rawUrl : null };
}

/** One Bitbucket pull-request object (list entry or single) -> the
 *  provider-neutral { id, title, body, url } shape the existing-PR update
 *  path reads. */
function mapBitbucketPull(pr) {
    const src = (pr && typeof pr === 'object') ? pr : {};
    const { id, url } = mapPullRequestResponse(src);
    return {
        id,
        title: typeof src.title === 'string' ? src.title : '',
        // description, falling back to summary.raw (same markdown source).
        body: typeof src.description === 'string' ? src.description
            : (src.summary && typeof src.summary.raw === 'string') ? src.summary.raw : '',
        url,
    };
}

const pullRequestResponse = Object.freeze({
    idField: PR_ID_FIELD,
    // The web URL is NESTED, not a flat field -- see the header note above.
    webUrlField: 'links.html.href',
    // Read from the body, never constructed -- contrast azure-devops.mjs.
    webUrlTemplate: null,
    map: mapPullRequestResponse,
});

export const BitbucketVCS = Object.freeze({
    name: 'bitbucket',
    extends: 'generic-git',
    rules: Object.freeze({
        [K.AUTH_EXPIRED]: AUTH_EXPIRED,
    }),
    httpFailureHint,
    matchesHost,
    capabilitiesForHost,
    // remote-URL -> { workspace, repo, canonical }, mirroring
    // ./azure-devops.mjs's own parseRepoRef axis (apra-fleet-qeq1.2).
    parseRepoRef,
    repoRefHint: REPO_REF_HINT,
    // apra-fleet-qeq1.9: OPTIONAL descriptor hook -- see ./index.mjs and the
    // "Provisioning" section above for why the push+pr level skips.
    buildProvisionArgs,
    // apra-fleet-qeq1.9: API tokens are never minted server-side -- see
    // above.
    authRemedy,
    // Preflight checks the labelled PR credential itself (REST probe +
    // username line), not only git ls-remote -- see credentialProbe above.
    credentialProbe,
    // Create is not an upsert: look the open PR up first and update it.
    findBeforeCreate: true,
    defaultAuthMode: null,
    // create/find/update pull-request builders; capabilitiesForHost lets the
    // Publish PR phase dispatch them via VCSModule.capabilities().
    builders: Object.freeze({
        'create-pull-request': buildBitbucketCreatePrCommand,
        'find-pull-request': buildBitbucketFindPrCommand,
        'update-pull-request': buildBitbucketUpdatePrCommand,
        comment: buildBitbucketCommentCommand,
        'list-comments': buildBitbucketListCommentsCommand,
        'update-comment': buildBitbucketUpdateCommentCommand,
        'delete-comment': buildBitbucketDeleteCommentCommand,
    }),
    // Text limits: Bitbucket Cloud documents no PR description or comment
    // limit (Server: under 32768); 3500 until a recorded real-provider probe
    // justifies more -- overflow costs extra comments, never text.
    descriptionMaxLength: 3500,
    commentMaxLength: 3500,
    // A pullrequest_comment object (create/update response, list item)
    // carries its browser link at links.html.href; without it the PR page's
    // #comment-<id> anchor is the same link.
    commentWebUrl: ({ response, ref, prUrl }) => {
        const r = response && typeof response === 'object' ? response : {};
        const href = r.links && r.links.html && r.links.html.href;
        if (typeof href === 'string') return href;
        if (typeof r.webUrl === 'string') return r.webUrl;
        const id = String((ref && ref.id) ?? r.id ?? '');
        return prUrl && /^\d+$/.test(id) ? `${prUrl}#comment-${id}` : null;
    },
    pullRequestResponse,
});

export default BitbucketVCS;
