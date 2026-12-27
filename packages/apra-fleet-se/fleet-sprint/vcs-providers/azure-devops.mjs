/**
 * AzureDevOpsVCS -- the Azure DevOps provider entry (apra-fleet-647.1.5.1).
 *
 * Registered so Azure DevOps is a first-class member of the SAME registry
 * that drives classifyFailure(), resolveProvider() and buildVcsCommand() --
 * before this file existed, 'azure-devops' was only a name-keyed entry in
 * vcs-module.mjs's now-deleted BUILDERS/DEFAULT_AUTH_MODES tables, which a
 * new provider had to also edit.
 *
 * No auth-mode axis of its own (a single PAT token field at
 * provision_vcs_auth time, same as Bitbucket -- see ./bitbucket.mjs).
 * apra-fleet-lzfv.2 adds the REST create-pull-request/comment builders (see
 * buildAzureDevOpsCreatePrCommand/buildAzureDevOpsCommentCommand below);
 * capabilitiesForHost()'s canOpenPullRequest is now true (apra-fleet-lzfv.5),
 * once runner.js's publish path could actually dispatch them (see that
 * function's doc comment). Any action WITHOUT a builder still fails closed
 * with a clear ASCII
 * "ERROR: ... does not yet implement action ..." from buildVcsCommand()
 * instead of a silently wrong command. Declaring `defaultAuthMode` (even as
 * `null`) is what makes 'azure-devops' part of resolveProvider()'s known
 * vocabulary -- see ./index.mjs's isAuthBackend().
 *
 * Extends GenericGitVCS for stderr classification. Azure DevOps' own
 * TF-numbered error codes (e.g. TF401019) previously were NOT added as a
 * dedicated pattern here, on the reasoning that the realistic full stderr for
 * an expired/invalid Azure DevOps credential over git-over-HTTPS still
 * carries git's own generic "fatal: Authentication failed for '<url>'" tail
 * line, which GenericGitVCS already classifies AUTH_EXPIRED (see
 * test/vcs-nongithub-auth-selfheal.test.mjs, apra-fleet-647.1.3.4).
 *
 * apra-fleet-417.6 (BLOCKS apra-fleet-647.1.3.4's own AC that no non-GitHub
 * provider signal is recognized without that tail): a bare 'remote:
 * TF401019: ...' line -- e.g. a REST/API path, or any transport that does not
 * append git's own tail -- reached classifyFailure() as UNKNOWN before this
 * pattern existed. TF401019's own text ("does not exist, or you do not have
 * permission to perform this operation") is Azure DevOps' deliberately
 * ambiguous repo-not-found-or-no-access message; re-minting the identical PAT
 * cannot fix either case (a missing repo needs creating, a real permission
 * gap needs granting), so this is AUTH_DENIED, not AUTH_EXPIRED -- consistent
 * with vcs-classify-failure.test.mjs's own AC1 example provider, which models
 * TF401019 the same way.
 *
 * apra-fleet-5co8.1.1 adds the host/URL axis: matchesHost(),
 * capabilitiesForHost() and parseRepoRef(). All three are descriptor hooks
 * dispatched from shared code (./index.mjs's resolveVcsProviderForHost(),
 * vcs-module.mjs's capabilities()), so no Azure DevOps conditional leaks into
 * a shared file. capabilitiesForHost() now reports canOpenPullRequest:true
 * (apra-fleet-lzfv.5) -- runner.js's publish path (raiseVcsPrForMember) is
 * provider-aware now, resolving the member's own registered provider instead
 * of hardcoding 'github', so this host can actually reach `builders` above.
 *
 * apra-fleet-5co8.4.1 adds two more additive rules on top of the bare
 * TF401019 AUTH_DENIED rule above (which stays exactly as-is): a REST 401 /
 * TF400813 both mean the PAT itself is expired or revoked (AUTH_EXPIRED --
 * re-minting the token is the fix), while a REST 403 is a missing-scope
 * refusal (AUTH_DENIED -- widening the PAT's scopes is the fix, per
 * skills/fleet/auth-azdevops.md's role/scope table). See the AUTH_EXPIRED /
 * AUTH_DENIED doc comments below for the exact texts and why each is
 * additive only, with no verdict moved for the pre-existing TF401019 case.
 *
 * apra-fleet-5co8.4.2 declares `authRemedy` (see its own doc comment below):
 * an auth-classified failure here can never be fixed by the shared reactive
 * self-heal alone, because a PAT is stored/redeployed, never re-minted --
 * runner.js prints this provider's remedy text via that generic descriptor
 * field rather than a provider-name conditional of its own.
 *
 * ASCII only.
 */

import { VCS_FAILURE_KINDS as K } from '../errors.mjs';
import { shQuote, curlBinary, assertToken, jsonBodyFromFile } from './shell-helpers.mjs';

/** Credential no longer good -- re-minting a PAT (skills/fleet/auth-azdevops.md
 *  "401 Unauthorized -> Create new PAT and re-deploy") is the remedy, so
 *  AUTH_EXPIRED, same split GenericGitVCS/GitHubVCS already use for a 401 vs a
 *  403.
 *
 *  apra-fleet-5co8.4.1: two independent signals both mean "the PAT itself is
 *  expired/revoked", not "wrong scope":
 *    - A bare trailing REST status line of '401'. VCSModule's curl builders
 *      append `-w '\n%{http_code}'` (see ./github.mjs's identical convention),
 *      so a REST call's own stdout ends in a status-code-only line; anchored
 *      to end-of-string/line so an inline "401" mentioned mid-sentence (which
 *      says nothing about THIS call's own outcome) is never matched.
 *      azure-devops.mjs's own REST builders (added apra-fleet-lzfv.2, below)
 *      append it too, and classifyFailure() is reachable standalone (see
 *      vcs-classify-failure.test.mjs AC1/'providers listed as known but
 *      unimplemented ... still classify'), and PAT validation elsewhere in
 *      the fleet already shells a curl+`-w '\n%{http_code}'` call against this
 *      same REST API (skills/fleet/auth-azdevops.md's own `curl -sf` Test
 *      section) whose failure text this rule must classify correctly today.
 *    - TF400813, whose text is a generic "resource not available" refusal
 *      that Azure DevOps also emits for an expired/revoked PAT (the org-URL
 *      misconfiguration case in the troubleshooting table above resolves
 *      through the SAME message; re-minting -- which also forces a fresh
 *      provision_vcs_auth pass where the org URL is re-checked -- is still the
 *      correct first remedy, per the design recorded on the parent
 *      apra-fleet-5co8.4 goal). */
const AUTH_EXPIRED = [
    /(?:^|\n)\s*401\s*$/,
    /TF400813/,
];

/** Identity understood, PAT itself still valid, access refused -- re-minting
 *  the SAME credential cannot fix either of these; the remedy is a broader
 *  scope (skills/fleet/auth-azdevops.md's role/scope table) or -- for
 *  TF401019 specifically -- the repo/permission grant itself. AUTH_DENIED.
 *
 *  apra-fleet-5co8.4.1:
 *    - A bare trailing REST status line of '403' (skills/fleet/auth-
 *      azdevops.md "403 Forbidden -> Create PAT with broader scopes"). Same
 *      anchored shape and same rationale as the 401 rule above -- mirrors it
 *      exactly, just the denied half of the 401/403 HTTP split.
 *    - TF401019 (unchanged from before this task -- see the module doc
 *      comment above and vcs-nongithub-auth-selfheal.test.mjs's real-bd
 *      end-to-end assertion through withGitSync, which this rule must keep
 *      passing verbatim): "does not exist, or you do not have permission" is
 *      Azure DevOps' deliberately ambiguous repo-not-found-or-no-access
 *      message; re-minting the identical PAT cannot fix either case. */
const AUTH_DENIED = [
    /(?:^|\n)\s*403\s*$/,
    /TF401019/,
];

/** Best-effort Azure DevOps TF-numbered error code, purely DIAGNOSTIC: never
 *  branch on it -- branch on `kind`. Falls back to a bare trailing REST status
 *  line (the `-w '\n%{http_code}'` convention -- see ./github.mjs's
 *  extractProviderCode for the same fallback), so a REST 401/403 with no
 *  TF-numbered code still surfaces its status for diagnostics. */
function extractProviderCode(raw) {
    const text = String(raw == null ? '' : raw);
    const tf = text.match(/\b(TF\d{6})\b/);
    if (tf) return tf[1];
    const trailing = text.match(/(?:^|\n)\s*(\d{3})\s*$/);
    return trailing ? trailing[1] : null;
}

/** The three Azure DevOps host forms, ANCHORED (never a substring test -- see
 *  the lookalike cases in test/vcs-azure-devops-repo-ref.test.mjs):
 *    - dev.azure.com          https remotes
 *    - ssh.dev.azure.com      the v3 ssh remotes
 *    - <org>.visualstudio.com the legacy host, plus bare visualstudio.com
 *  Contrast GitHubVCS.matchesHost(), which is deliberately a substring test
 *  because GitHub Enterprise Server hosts have no fixed domain; Azure DevOps
 *  is a hosted-only service with exactly these domains, so anchoring costs
 *  nothing and keeps `dev.azure.com.evil.example` from being claimed. */
const HOST_RE = /^(?:dev\.azure\.com|ssh\.dev\.azure\.com|(?:[a-z0-9-]+\.)*visualstudio\.com)$/i;

/** Host-recognition for VCSModule.capabilities() and
 *  resolveVcsProviderForHost() (see ./index.mjs). */
function matchesHost(host) {
    return typeof host === 'string' && HOST_RE.test(host.trim());
}

/** TRUE (apra-fleet-lzfv.5), now that `builders` (apra-fleet-lzfv.2) is
 *  reachable through a publish path that actually knows how to dispatch them
 *  -- honouring the lockstep rule in ./index.mjs's REQUIRED EXPORT SHAPE: a
 *  host never ADVERTISES a pull request it cannot actually deliver. Before
 *  this flip, Azure DevOps genuinely could not: runner.js's publish path
 *  (raiseVcsPrForMember) called buildCreatePrCommand with a HARDCODED
 *  `provider: 'github'` and a two-part 'owner/name' repo, so an Azure DevOps
 *  remote reaching it died inside GitHubVCS's assertRepo on the three-part
 *  org/project/repo canonical ("invalid repo ... expected \"owner/name\"")
 *  instead of building this file's command -- measured, not assumed:
 *  test/mock-sprint-azure-devops-vcs-preflight.test.mjs failed 2 of 3 with the
 *  flip alone and passed 3 of 3 without it. raiseVcsPrForMember now resolves
 *  the member's own registered provider (VCSModule.resolveProvider(), never
 *  hardcoded) and reads the provider-owned repoRef/response-mapping
 *  descriptors instead of a GitHub literal, which is what makes this flip
 *  safe. */
function capabilitiesForHost(_host) {
    return { canOpenPullRequest: true };
}

/** Percent-decode one path segment; an invalid escape (e.g. a bare '%') is
 *  left as-is rather than throwing, because parseRepoRef must never throw. */
function decodeSegment(segment) {
    try {
        return decodeURIComponent(segment);
    } catch {
        return segment;
    }
}

/** Split `path` into non-empty, percent-decoded segments with any trailing
 *  '.git' stripped off the LAST one. */
function pathSegments(path) {
    const raw = String(path).split('/').filter((part) => part !== '');
    if (raw.length === 0) return raw;
    raw[raw.length - 1] = raw[raw.length - 1].replace(/\.git$/i, '');
    return raw.map(decodeSegment);
}

/** Split a remote URL into { host, path } for BOTH shapes git speaks: a real
 *  scheme'd URL (https/ssh, with optional userinfo and port) and the scp-like
 *  shorthand `git@host:path` that `new URL()` cannot parse at all. */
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

function makeRef(org, project, repo) {
    if (!org || !project || !repo) return null;
    return {
        org,
        project,
        repo,
        canonical: `${org}/${project}/${repo}`,
    };
}

/**
 * Parse an Azure DevOps git remote URL into its { org, project, repo,
 * canonical } coordinates -- the identity every Azure DevOps REST call needs
 * (https://dev.azure.com/{org}/{project}/_apis/git/repositories/{repo}/...).
 *
 * Recognized shapes:
 *   https://[user@]dev.azure.com/ORG/PROJECT/_git/REPO[.git][/]
 *   https://[user@]dev.azure.com/ORG/_git/REPO            (project == repo)
 *   git@ssh.dev.azure.com:v3/ORG/PROJECT/REPO[.git]
 *   ssh://git@ssh.dev.azure.com[:22]/v3/ORG/PROJECT/REPO[.git]
 *   https://ORG.visualstudio.com/[DefaultCollection/]PROJECT/_git/REPO[.git]
 *   https://ORG.visualstudio.com/_git/REPO                (project == repo)
 *
 * The project-omitted shorthand is how Azure DevOps itself renders a repo
 * whose name equals its project's, so taking the repo name as the project is
 * the correct expansion, not a guess.
 *
 * Percent-encoded project names (the common case -- Azure DevOps allows
 * spaces in project names) are decoded in EVERY returned field, so `canonical`
 * is a display/identity key, not a URL fragment: re-encode per segment before
 * building a request URL from it.
 *
 * NEVER throws and NEVER partially guesses: anything that is not one of the
 * shapes above -- including a non-Azure host and a lookalike like
 * `dev.azure.com.evil.example` -- returns null, so the caller can raise its
 * own typed ERROR naming the expected shape (apra-fleet-5co8.1.2) instead of
 * proceeding with half-parsed coordinates.
 *
 * @param {unknown} remoteUrl
 * @returns {{ org: string, project: string, repo: string, canonical: string }|null}
 */
function parseRepoRef(remoteUrl) {
    if (typeof remoteUrl !== 'string') return null;
    const url = remoteUrl.trim();
    if (!url) return null;

    const split = splitRemote(url);
    if (!split || !matchesHost(split.host)) return null;

    const segments = pathSegments(split.path);
    if (segments.length === 0) return null;

    // ssh v3 form: exactly v3/ORG/PROJECT/REPO -- no _git marker, no
    // project-omitted shorthand (Azure DevOps always emits all three).
    if (segments[0].toLowerCase() === 'v3') {
        if (segments.length !== 4) return null;
        return makeRef(segments[1], segments[2], segments[3]);
    }

    // https forms: the '_git' marker separates the org/project prefix from
    // the single repo segment. Requiring the marker to be second-from-last is
    // what rejects both a missing repo and any extra trailing segment.
    const marker = segments.indexOf('_git');
    if (marker === -1 || marker !== segments.length - 2) return null;
    const repo = segments[segments.length - 1];
    let prefix = segments.slice(0, marker);

    const legacy = /visualstudio\.com$/i.test(split.host);
    if (legacy) {
        // Legacy host: the org is the HOSTNAME label, not a path segment, and
        // an explicit collection segment (historically 'DefaultCollection')
        // may precede the project.
        const org = split.host.split('.')[0];
        if (!org || org.toLowerCase() === 'visualstudio') return null;
        if (prefix.length > 0 && prefix[0].toLowerCase() === 'defaultcollection') prefix = prefix.slice(1);
        if (prefix.length > 1) return null;
        return makeRef(org, prefix[0] || repo, repo);
    }

    if (prefix.length < 1 || prefix.length > 2) return null;
    return makeRef(prefix[0], prefix[1] || repo, repo);
}

/** The documented default credential-store entry holding an Azure DevOps PAT
 *  (skills/fleet/auth-azdevops.md, "Storing tokens for reuse":
 *  `credential_store_set name=azdevops_pat`).
 *  A per-sprint override is passed via runner.js args and threaded
 *  through buildProvisionArgs (apra-fleet-5co8.2.3); when unset, this
 *  default is used. */
const DEFAULT_PAT_SECRET = 'azdevops_pat';

/** The remote shapes parseRepoRef() expects, quoted into every
 *  operator-facing remedy this module produces (see `repoRefHint` below):
 *  the modern host an operator copies out of the "Clone" dialog and the
 *  legacy per-org host older projects still live on. */
const REPO_REF_HINT = 'https://dev.azure.com/ORG/PROJECT/_git/REPO or https://ORG.visualstudio.com/[DefaultCollection/]PROJECT/_git/REPO';

/** Classify a remote URL parseRepoRef() accepts by the HOST it lands on:
 *  which transport git will use (a PAT only applies to https; ssh uses the
 *  member's key) and whether it is the legacy `<org>.visualstudio.com` host,
 *  which needs the credential bound to that host rather than dev.azure.com.
 *  Returns null for anything parseRepoRef() rejects. */
function classifyRemote(remoteUrl) {
    if (typeof remoteUrl !== 'string' || !remoteUrl.trim()) return null;
    const split = splitRemote(remoteUrl.trim());
    if (!split || !matchesHost(split.host)) return null;
    const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(remoteUrl.trim())
        ? remoteUrl.trim().replace(/:\/\/.*$/, '').toLowerCase()
        : 'ssh';
    const transport = scheme === 'ssh' ? 'ssh' : 'https';
    const legacy = /visualstudio\.com$/i.test(split.host);
    const sshHost = /^(?:ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com)$/i.test(split.host);
    return { host: split.host, transport, legacy, legacyHttpsHost: legacy && !sshHost && transport === 'https' };
}

/**
 * Build the provision_vcs_auth argument object for an Azure DevOps member
 * (apra-fleet-5co8.2.1).
 *
 * WHY A HOOK: the shared argument shape (`git_access` + a `repos` allowlist)
 * is GitHub-App vocabulary. Azure DevOps has no App/installation model at all
 * -- a PAT is minted by a human against an ORG, so what provision_vcs_auth
 * needs here is `org_url` plus the token, and `git_access`/`repos` are
 * meaningless. Expressing that as a descriptor hook keeps the difference in
 * this file instead of adding a provider branch to the shared caller.
 *
 * SECRET TRANSPORT: the PAT is passed as a `{{secret.NAME}}` PLACEHOLDER, never
 * a value. Resolution happens hub-side inside the fleet server; the orchestrator
 * process that calls this hook never holds, logs or transports the plaintext,
 * and a remote member (which has no secret store of its own) never has to.
 * That is also why a missing store entry is a TYPED ERROR rather than a prompt:
 * an unattended preflight/self-heal has no operator attached, and an
 * out-of-band prompt there would stall the sprint instead of failing it.
 *
 * HOST BINDING: the server binds the PAT's git credential helper to the host
 * named by `scope_url` (default dev.azure.com). git looks credentials up by
 * the remote's OWN hostname, so a member whose remote is on the legacy
 * `<org>.visualstudio.com` host gets `scope_url` set to that host here;
 * otherwise the argument is omitted and the server default applies, which
 * keeps the modern-host call byte-identical to what it was. An ssh remote
 * cannot take a PAT at all: the PAT is still deployed (the REST
 * pull-request call reads it), and `note` says that git push relies on the
 * member's SSH key instead.
 *
 * @param {{ base: object, repoRef: ({ org: string }|null|undefined),
 *           availableSecrets: string[]|null, unavailableSecrets?: Object<string, string>, secretName?: string,
 *           remoteUrl?: string, remoteReadError?: string|null }} ctx
 *   `base` is the shared argument object the caller would otherwise send;
 *   `repoRef` is this provider's own parseRepoRef() output for the member's
 *   remote; `availableSecrets` is the credential-store entry names the caller
 *   observed (null when it could not be read -- then the check is skipped
 *   rather than guessed, and a genuinely missing secret still fails loudly
 *   server-side). `remoteUrl` is the raw remote the caller read (used only to
 *   pick the credential host and to word the error precisely) and
 *   `remoteReadError` the reason it could not be read, when that is why
 *   `repoRef` is null -- a read failure is NOT a malformed remote and the
 *   error must not tell the operator to fix their URL.
 * @returns {{ args: object, note?: string }|{ error: string }}
 */
function buildProvisionArgs(ctx) {
    const { base = {}, repoRef, availableSecrets, unavailableSecrets, secretName, remoteUrl, remoteReadError } = ctx || {};
    const org = repoRef && typeof repoRef.org === 'string' ? repoRef.org.trim() : '';
    if (!org) {
        const raw = typeof remoteUrl === 'string' ? remoteUrl.trim() : '';
        const why = remoteReadError
            ? `the member's git remote could not be read (${remoteReadError})`
            : raw
                ? `the member's git remote '${raw}' is not a recognized Azure DevOps repository URL`
                : `no organization could be derived from the member's git remote`;
        return {
            error: `ERROR: cannot provision Azure DevOps auth for member '${base.member_name}': ${why}; expected a remote of the shape ${REPO_REF_HINT}`,
        };
    }

    // The PR path (Publish PR, [ABORTED] PR) asks for push+pr just before its
    // REST call. A PAT has no just-in-time scope axis to widen and the fleet
    // cannot mint one, so re-provisioning there only re-deploys the same PAT
    // -- and every provision_vcs_auth call can rewrite this member's helper
    // and run the server's legacy-credential migration (which, on a local
    // member, is the operator's own credential). Keep the credential already
    // deployed and go straight to the pull-request call (same answer
    // bitbucket.mjs gives).
    if (base.git_access === 'push+pr') {
        return {
            skip: true,
            note: `member '${base.member_name}' is on Azure DevOps, whose PAT has no just-in-time scope axis to widen and cannot be minted by the fleet; keeping the credential already deployed for organization '${org}' and going straight to the pull-request call`,
        };
    }

    const name = (typeof secretName === 'string' && secretName.trim()) ? secretName.trim() : DEFAULT_PAT_SECRET;
    if (unavailableSecrets?.[name]) {
        return { error: `ERROR: cannot provision Azure DevOps auth for member '${base.member_name}': the stored secret '${name}' cannot be used now: ${unavailableSecrets[name]}` };
    }
    if (Array.isArray(availableSecrets) && !availableSecrets.includes(name)) {
        return {
            error: `ERROR: cannot provision Azure DevOps auth for member '${base.member_name}': the credential store has no entry named '${name}'. Store the PAT first with: credential_store_set name=${name}`,
        };
    }

    const shape = classifyRemote(remoteUrl);
    const args = {
        member_name: base.member_name,
        provider: base.provider,
        // Base org URL with no trailing path -- see auth-azdevops.md's
        // "Org URL must be base URL without trailing path" note and the
        // TF400813 troubleshooting row, which is what a wrong org URL
        // surfaces as. Always the MODERN host: the REST API serves every
        // org there, legacy-hosted or not.
        org_url: `https://dev.azure.com/${org}`,
        // Placeholder, NOT a value. See SECRET TRANSPORT above.
        pat: `{{secret.${name}}}`,
    };
    if (shape && shape.legacyHttpsHost) {
        // See HOST BINDING above: bind the credential helper to the legacy
        // host the member actually pushes to.
        args.scope_url = `https://${shape.host}`;
    }
    const note = shape && shape.transport === 'ssh'
        ? `member '${base.member_name}' pushes over ssh (${shape.host}); the Azure DevOps PAT is deployed for REST pull-request calls only and git push authenticates with the member's own SSH key, which the fleet does not manage`
        : undefined;
    return note ? { args, note } : { args };
}

// ---------------------------------------------------------------------------
// REST command builders (apra-fleet-lzfv.2)
// ---------------------------------------------------------------------------
//
// PARAMETER CONTRACT (the shape buildVcsCommand() hands a builder, and what
// apra-fleet-lzfv.3's golden tests and apra-fleet-lzfv.4's response mapping
// read as this provider's contract):
//
//   provider  'azure-devops'
//   repoRef   OPTIONAL { org, project, repo } -- parseRepoRef()'s own output,
//             passed straight through. Individual org/project/repo params
//             take PRECEDENCE over the matching repoRef field, so a caller can
//             override one coordinate without rebuilding the object.
//   org/project/repo  the three coordinates every Azure DevOps REST call
//             needs. All three are required after the repoRef merge; a missing
//             one is a typed ERROR naming the expected remote shape, never a
//             half-built URL.
//   base/head branch names, in GitHub's OWN vocabulary deliberately (`base` =
//             the branch merged INTO -> targetRefName, `head` = the branch
//             merged FROM -> sourceRefName). Keeping github.mjs's field names
//             is what lets runner.js stay provider-agnostic -- see
//             ./index.mjs's "NO OTHER FILE under fleet-sprint/ changes".
//   title/body  PR title and description.
//   pull_request_id  (comment only) the PR to annotate.
//   token     the PAT. REQUIRED -- assertToken() throws the shared typed ERROR.
//   os        resolveMemberOs()'s value ('windows'/'linux'/'darwin'). Selects
//             the curl BINARY token via curlBinary() (curl.exe on Windows,
//             which stays OS-keyed because curl.exe is equally resolvable from
//             PowerShell and from Git-for-Windows bash), and is the fallback
//             input to the quoting dialect when `shell` is unresolved.
//   shell     the member's registered COMMAND SHELL as resolved by runner.js's
//             resolveMemberTarget() -- 'gitbash' | 'pwsh7' | 'powershell5' |
//             '' -- and the primary input to shQuote()'s quoting DIALECT:
//             gitbash -> POSIX even on Windows, pwsh7/powershell5 -> PowerShell
//             doubling, unresolved + windows -> PowerShell doubling (the
//             historical fallback, byte-identical). Distinct from `os`: a
//             Windows member running gitbash needs curl.exe with POSIX quoting.
//
// AUTH: Azure DevOps' REST API takes a PAT as HTTP Basic with an EMPTY
// username (`-u :PAT`), NOT a bearer token -- the exact form skills/fleet/
// auth-azdevops.md already documents for its connectivity Test call. The PAT
// therefore appears in `command` ONLY; `logSafeCommand` is built by the same
// closure with REDACTED substituted, so no field other than `command` can
// carry it.
//
// URL ENCODING: parseRepoRef() percent-DECODES every field it returns (Azure
// DevOps project names commonly contain spaces), so each coordinate is
// re-encoded per segment here -- see parseRepoRef's own doc note.

/** api-version pinned to 7.1, matching skills/fleet/auth-azdevops.md's own
 *  REST calls. Pinned, never floating: an unversioned Azure DevOps REST call
 *  is rejected outright. */
const API_VERSION = '7.1';

/** Same fixed marker github.mjs uses, so a log scrubber/assertion looking for
 *  a redacted VCS command matches identically across providers. */
const REDACTED = '***REDACTED***';

/** Merge a `repoRef` object with any explicit org/project/repo overrides and
 *  require all three. Throws the typed ERROR (quoting REPO_REF_HINT, the same
 *  remedy text repoRefHint publishes) rather than building a partial URL.
 *
 *  apra-fleet-5co8.11: an explicit param takes precedence over the matching
 *  repoRef field (see the PARAMETER CONTRACT doc block above), but a caller
 *  can hand this a three-part canonical (parseRepoRef()'s own
 *  `org/project/repo` string, or github.mjs's two-part `owner/name`) as a
 *  SINGLE coordinate -- most plausibly `repo` -- instead of splitting it
 *  first. repoApiBase() would then percent-encode the whole slash-bearing
 *  string into one URL segment, building a silently wrong URL (a 404 at
 *  request time) rather than failing at build time. Reject a '/' inside
 *  `org` or `repo` with the same typed ERROR raised for a missing
 *  coordinate, so the mistake surfaces immediately instead of round-tripping
 *  through a live REST call first. `project` is EXCLUDED from this check: an
 *  Azure DevOps project name is decoded free-form by parseRepoRef() and a
 *  literal '/' inside it is a legitimate value re-encoded per segment by
 *  repoApiBase() below (pinned by "each coordinate is percent-encoded per URL
 *  segment" in vcs-azure-devops-builders.test.mjs), not a coordinate-mixing
 *  mistake -- org and repo, by contrast, are never expected to contain one. */
function assertRepoCoords(params, action) {
    const ref = (params && typeof params.repoRef === 'object' && params.repoRef) ? params.repoRef : {};
    const pick = (key) => {
        const own = params && params[key] != null ? params[key] : ref[key];
        return String(own ?? '').trim();
    };
    const org = pick('org');
    const project = pick('project');
    const repo = pick('repo');
    const missing = [['org', org], ['project', project], ['repo', repo]].filter(([, v]) => !v).map(([k]) => k);
    if (missing.length > 0) {
        throw new Error(`ERROR: VCSModule: azure-devops "${action}" needs org, project and repo (missing: ${missing.join(', ')}) -- pass them explicitly or as the repoRef parsed from a remote of the shape ${REPO_REF_HINT}.`);
    }
    const slashed = [['org', org], ['repo', repo]].filter(([, v]) => v.includes('/'));
    if (slashed.length > 0) {
        throw new Error(`ERROR: VCSModule: azure-devops "${action}" got a '/' inside ${slashed.map(([k]) => k).join(', ')} -- pass the three org/project/repo coordinates SEPARATELY, not a combined "org/project/repo" string, per the remote shape ${REPO_REF_HINT}.`);
    }
    return { org, project, repo };
}

/** The org/project/repo REST prefix, each coordinate re-encoded per segment. */
function repoApiBase({ org, project, repo }) {
    return `https://dev.azure.com/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_apis/git/repositories/${encodeURIComponent(repo)}`;
}

/** Azure DevOps' pullrequests endpoint takes FULL ref names
 *  ('refs/heads/main'), not the bare branch names GitHub's API takes, and
 *  rejects a bare name outright. An input that already carries a 'refs/'
 *  prefix is passed through untouched so a caller holding a real ref (e.g.
 *  'refs/heads/feat/x') is never double-prefixed. */
function toFullRef(branch) {
    const value = String(branch).trim();
    return /^refs\//i.test(value) ? value : `refs/heads/${value}`;
}

/**
 * Build the Azure DevOps REST "create pull request" curl command.
 * POST {org}/{project}/_apis/git/repositories/{repo}/pullrequests?api-version=7.1
 * -- see https://learn.microsoft.com/rest/api/azure/devops/git/pull-requests/create
 */
function buildAzureDevOpsCreatePrCommand(params) {
    const { base, head, title, body, token, os, shell, payload_path: payloadPath } = params || {};
    const coords = assertRepoCoords(params, 'create-pull-request');
    const safeToken = assertToken(token);
    if (!base) throw new Error('ERROR: VCSModule: "base" branch is required to build a create-pull-request command.');
    if (!head) throw new Error('ERROR: VCSModule: "head" branch is required to build a create-pull-request command.');
    if (!title) throw new Error('ERROR: VCSModule: "title" is required to build a create-pull-request command.');

    const payload = {
        sourceRefName: toFullRef(head),
        targetRefName: toFullRef(base),
        title,
    };
    if (body !== undefined) payload.description = body;
    const payloadJson = JSON.stringify(payload);
    const bodyArg = jsonBodyFromFile(payloadJson, payloadPath, os, shell, 'create-pull-request');
    const url = `${repoApiBase(coords)}/pullrequests?api-version=${API_VERSION}`;

    const buildCurl = (authToken) => [
        `${curlBinary(os)} -sS -X POST`,
        `-u ${shQuote(`:${authToken}`, os, shell)}`,
        `-H ${shQuote('Content-Type: application/json', os, shell)}`,
        `-H ${shQuote('Accept: application/json', os, shell)}`,
        bodyArg.arg,
        `-w ${shQuote('\n%{http_code}', os, shell)}`,
        url,
    ].join(' ');

    return {
        provider: 'azure-devops',
        action: 'create-pull-request',
        command: buildCurl(safeToken),
        logSafeCommand: buildCurl(REDACTED),
        // The request body, for the caller to stage at payload.path before
        // dispatch (see shell-helpers.mjs jsonBodyFromFile).
        payload: bodyArg.payload,
        // Interpretation contract, same field NAMES github.mjs uses so a
        // consumer reads it generically:
        //   - 2xx                   -> success; body has .pullRequestId
        //   - 409 + TF401179        -> an active PR for this source/target
        //                              pair already exists, which is the
        //                              idempotent re-run case, so success
        //   - anything else         -> error
        interpret: {
            successStatusRange: [200, 299],
            alreadyExistsStatus: 409,
            alreadyExistsPattern: 'TF401179',
        },
    };
}

/**
 * Build the Azure DevOps REST "comment on a pull request" curl command, used
 * to annotate an existing PR when a sprint aborts after the PR was already
 * raised (rather than opening a second PR for the same source branch).
 * POST .../pullrequests/{id}/threads?api-version=7.1 -- Azure DevOps has no
 * bare "PR comment" resource: a comment is one entry in a THREAD, so a single
 * text comment is posted as a new active thread carrying exactly one comment.
 * See https://learn.microsoft.com/rest/api/azure/devops/git/pull-request-threads/create
 */
function buildAzureDevOpsCommentCommand(params) {
    const { pull_request_id: pullRequestId, body, token, os, shell, payload_path: payloadPath } = params || {};
    const coords = assertRepoCoords(params, 'comment');
    const safeToken = assertToken(token);
    if (!pullRequestId) throw new Error('ERROR: VCSModule: "pull_request_id" is required to build an azure-devops comment command.');
    if (!body) throw new Error('ERROR: VCSModule: "body" is required to build a comment command.');

    const payloadJson = JSON.stringify({
        comments: [{ parentCommentId: 0, content: body, commentType: 'text' }],
        status: 'active',
    });
    const bodyArg = jsonBodyFromFile(payloadJson, payloadPath, os, shell, 'comment');
    const url = `${repoApiBase(coords)}/pullrequests/${encodeURIComponent(String(pullRequestId))}/threads?api-version=${API_VERSION}`;

    const buildCurl = (authToken) => [
        `${curlBinary(os)} -sS -X POST`,
        `-u ${shQuote(`:${authToken}`, os, shell)}`,
        `-H ${shQuote('Content-Type: application/json', os, shell)}`,
        `-H ${shQuote('Accept: application/json', os, shell)}`,
        bodyArg.arg,
        `-w ${shQuote('\n%{http_code}', os, shell)}`,
        url,
    ].join(' ');

    return {
        provider: 'azure-devops',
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
// An Azure DevOps PR comment lives in a THREAD (see the comment builder
// above, which posts one active thread carrying exactly one comment). A
// listed comment therefore maps to { id, body, ref: { threadId, commentId } }
// -- the thread's FIRST (root) comment, which is the one the engine posts;
// deleted threads/comments and system comments (vote/status events) are
// skipped. See
// https://learn.microsoft.com/rest/api/azure/devops/git/pull-request-threads/list
// and .../pull-request-thread-comments/update | delete.

/** The numeric PR id every comment action's URL carries. */
function assertPullRequestId(params, action) {
    const id = String((params && params.pull_request_id) ?? '').trim();
    if (!/^\d+$/.test(id)) throw new Error(`ERROR: VCSModule: a numeric "pull_request_id" is required to build an azure-devops ${action} command.`);
    return id;
}

/** The { threadId, commentId } a list mapping returned, both numeric. */
function assertThreadCommentRef(ref, action) {
    const threadId = String((ref && ref.threadId) ?? '').trim();
    const commentId = String((ref && ref.commentId) ?? '').trim();
    if (!/^\d+$/.test(threadId) || !/^\d+$/.test(commentId)) {
        throw new Error(`ERROR: VCSModule: a "comment_ref" with numeric threadId and commentId (from list-comments) is required to build an azure-devops ${action} command.`);
    }
    return { threadId, commentId };
}

/** GET .../pullrequests/{id}/threads?api-version=7.1 */
function buildAzureDevOpsListCommentsCommand(params) {
    const { token, os, shell } = params || {};
    const coords = assertRepoCoords(params, 'list-comments');
    const safeToken = assertToken(token);
    const prId = assertPullRequestId(params, 'list-comments');
    const url = `${repoApiBase(coords)}/pullrequests/${prId}/threads?api-version=${API_VERSION}`;
    const buildCurl = (authToken) => [
        `${curlBinary(os)} -sS -X GET`,
        `-u ${shQuote(`:${authToken}`, os, shell)}`,
        `-H ${shQuote('Accept: application/json', os, shell)}`,
        `-w ${shQuote('\n%{http_code}', os, shell)}`,
        shQuote(url, os, shell),
    ].join(' ');
    return {
        provider: 'azure-devops',
        action: 'list-comments',
        command: buildCurl(safeToken),
        logSafeCommand: buildCurl(REDACTED),
        interpret: { successStatusRange: [200, 299] },
        /** 2xx body ({ value: [thread] }) -> [{ id, body, ref: { threadId, commentId } }]. */
        mapResponse: (respBody) => {
            const threads = respBody && Array.isArray(respBody.value) ? respBody.value : [];
            const out = [];
            for (const thread of threads) {
                if (!thread || thread.isDeleted === true || !Number.isInteger(thread.id)) continue;
                const comments = Array.isArray(thread.comments) ? thread.comments : [];
                const root = comments.find((c) => c && (c.parentCommentId === 0 || c.parentCommentId == null));
                if (!root || root.isDeleted === true || root.commentType === 'system' || !Number.isInteger(root.id)) continue;
                out.push({
                    id: `${thread.id}/${root.id}`,
                    body: typeof root.content === 'string' ? root.content : '',
                    ref: { threadId: thread.id, commentId: root.id },
                });
            }
            return out;
        },
    };
}

/** PATCH .../pullrequests/{id}/threads/{threadId}/comments/{commentId}?api-version=7.1 with { content }. */
function buildAzureDevOpsUpdateCommentCommand(params) {
    const { token, os, shell, body, comment_ref: ref, payload_path: payloadPath } = params || {};
    const coords = assertRepoCoords(params, 'update-comment');
    const safeToken = assertToken(token);
    const prId = assertPullRequestId(params, 'update-comment');
    const { threadId, commentId } = assertThreadCommentRef(ref, 'update-comment');
    if (typeof body !== 'string') throw new Error('ERROR: VCSModule: "body" (a string; empty is allowed) is required to build an update-comment command.');
    const bodyArg = jsonBodyFromFile(JSON.stringify({ content: body }), payloadPath, os, shell, 'update-comment');
    const url = `${repoApiBase(coords)}/pullrequests/${prId}/threads/${threadId}/comments/${commentId}?api-version=${API_VERSION}`;
    const buildCurl = (authToken) => [
        `${curlBinary(os)} -sS -X PATCH`,
        `-u ${shQuote(`:${authToken}`, os, shell)}`,
        `-H ${shQuote('Content-Type: application/json', os, shell)}`,
        `-H ${shQuote('Accept: application/json', os, shell)}`,
        bodyArg.arg,
        `-w ${shQuote('\n%{http_code}', os, shell)}`,
        url,
    ].join(' ');
    return {
        provider: 'azure-devops',
        action: 'update-comment',
        command: buildCurl(safeToken),
        logSafeCommand: buildCurl(REDACTED),
        payload: bodyArg.payload,
        interpret: { successStatusRange: [200, 299] },
    };
}

/** DELETE .../pullrequests/{id}/threads/{threadId}/comments/{commentId}?api-version=7.1 */
function buildAzureDevOpsDeleteCommentCommand(params) {
    const { token, os, shell, comment_ref: ref } = params || {};
    const coords = assertRepoCoords(params, 'delete-comment');
    const safeToken = assertToken(token);
    const prId = assertPullRequestId(params, 'delete-comment');
    const { threadId, commentId } = assertThreadCommentRef(ref, 'delete-comment');
    const url = `${repoApiBase(coords)}/pullrequests/${prId}/threads/${threadId}/comments/${commentId}?api-version=${API_VERSION}`;
    const buildCurl = (authToken) => [
        `${curlBinary(os)} -sS -X DELETE`,
        `-u ${shQuote(`:${authToken}`, os, shell)}`,
        `-H ${shQuote('Accept: application/json', os, shell)}`,
        `-w ${shQuote('\n%{http_code}', os, shell)}`,
        url,
    ].join(' ');
    return {
        provider: 'azure-devops',
        action: 'delete-comment',
        command: buildCurl(safeToken),
        logSafeCommand: buildCurl(REDACTED),
        interpret: { successStatusRange: [200, 299] },
    };
}

// ---------------------------------------------------------------------------
// Pull-request RESPONSE mapping (apra-fleet-lzfv.4)
// ---------------------------------------------------------------------------
//
// Azure DevOps' create-pull-request 2xx body speaks a DIFFERENT dialect than
// GitHub's: the identifier is `pullRequestId` (not `number`), and the body
// carries NO browsable web URL at all -- its `url` field is the REST resource
// (.../_apis/git/repositories/{id}/pullRequests/{id}), which is not a page an
// operator can open. The browsable URL therefore has to be CONSTRUCTED from
// the same org/project/repo coordinates the request was built from plus the
// returned id. Declaring both here (rather than teaching the caller either
// dialect) is the whole point of the contract -- see ./index.mjs and
// ./github.mjs's mirror-image declaration.

const PR_ID_FIELD = 'pullRequestId';

/** The browsable pull request page Azure DevOps renders for a PR -- the shape
 *  the web UI itself uses:
 *  https://dev.azure.com/{org}/{project}/_git/{repo}/pullrequest/{id}
 *  (the same org/project/_git/repo prefix as the clone URL REPO_REF_HINT
 *  quotes). Published as a template string so a consumer that must mirror this
 *  contract elsewhere (canonical VCS types / fleet client) can restate it
 *  without re-deriving it. */
const PR_WEB_URL_TEMPLATE = 'https://dev.azure.com/{org}/{project}/_git/{repo}/pullrequest/{id}';

/** Soft coordinate pick for the response mapping: unlike assertRepoCoords()
 *  (which is building a request URL and MUST fail loudly), a response mapping
 *  never throws -- a missing coordinate simply yields `url: null`, so a caller
 *  reporting an otherwise successful PR is never turned into a crash. */
function softRepoCoords(ctx) {
    const source = (ctx && typeof ctx === 'object') ? ctx : {};
    const ref = (source.repoRef && typeof source.repoRef === 'object') ? source.repoRef : {};
    const pick = (key) => String((source[key] != null ? source[key] : ref[key]) ?? '').trim();
    return { org: pick('org'), project: pick('project'), repo: pick('repo') };
}

/** Map an Azure DevOps create-pull-request response body to { id, url }.
 *  Reads the DECLARED id field above, and builds the web URL from `ctx`'s
 *  org/project/repo (each segment re-encoded, same reason repoApiBase() does).
 *  `ctx` accepts either explicit org/project/repo or a `repoRef` object -- the
 *  same shape the builders take. */
function mapPullRequestResponse(body, ctx) {
    const source = (body && typeof body === 'object') ? body : {};
    const rawId = source[PR_ID_FIELD];
    let id = null;
    if (typeof rawId === 'number' && Number.isFinite(rawId)) id = rawId;
    else if (typeof rawId === 'string' && /^\d+$/.test(rawId.trim())) id = Number(rawId.trim());
    if (id === null) return { id: null, url: null };

    const { org, project, repo } = softRepoCoords(ctx);
    if (!org || !project || !repo) return { id, url: null };
    const url = `https://dev.azure.com/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_git/${encodeURIComponent(repo)}/pullrequest/${encodeURIComponent(String(id))}`;
    return { id, url };
}

const pullRequestResponse = Object.freeze({
    idField: PR_ID_FIELD,
    // No web-URL field exists in the body -- it is constructed, see above.
    webUrlField: null,
    webUrlTemplate: PR_WEB_URL_TEMPLATE,
    map: mapPullRequestResponse,
});

/** Map one Azure DevOps pull request object to the provider-neutral
 *  { id, title, body, url } shape the existing-PR update path reads. */
function mapAzureDevOpsPull(pr, coords) {
    const src = (pr && typeof pr === 'object') ? pr : {};
    const { id, url } = mapPullRequestResponse(src, coords);
    return {
        id,
        title: typeof src.title === 'string' ? src.title : '',
        body: typeof src.description === 'string' ? src.description : '',
        url,
    };
}

/**
 * Build the Azure DevOps REST "find the active pull request for source ->
 * target" curl command, used on the already-exists (409 TF401179) path to
 * learn the existing PR's id and current description.
 * GET .../pullrequests?searchCriteria.sourceRefName=..&searchCriteria.targetRefName=..
 *     &searchCriteria.status=active&api-version=7.1
 * -- see https://learn.microsoft.com/rest/api/azure/devops/git/pull-requests/get-pull-requests
 * The URL carries '&', so it is quoted like every other argument.
 */
function buildAzureDevOpsFindPrCommand(params) {
    const { base, head, token, os, shell } = params || {};
    const coords = assertRepoCoords(params, 'find-pull-request');
    const safeToken = assertToken(token);
    if (!base) throw new Error('ERROR: VCSModule: "base" branch is required to build a find-pull-request command.');
    if (!head) throw new Error('ERROR: VCSModule: "head" branch is required to build a find-pull-request command.');
    const query = [
        `searchCriteria.sourceRefName=${encodeURIComponent(toFullRef(head))}`,
        `searchCriteria.targetRefName=${encodeURIComponent(toFullRef(base))}`,
        'searchCriteria.status=active',
        `api-version=${API_VERSION}`,
    ].join('&');
    const url = `${repoApiBase(coords)}/pullrequests?${query}`;

    const buildCurl = (authToken) => [
        `${curlBinary(os)} -sS -X GET`,
        `-u ${shQuote(`:${authToken}`, os, shell)}`,
        `-H ${shQuote('Accept: application/json', os, shell)}`,
        `-w ${shQuote('\n%{http_code}', os, shell)}`,
        shQuote(url, os, shell),
    ].join(' ');

    return {
        provider: 'azure-devops',
        action: 'find-pull-request',
        command: buildCurl(safeToken),
        logSafeCommand: buildCurl(REDACTED),
        interpret: { successStatusRange: [200, 299] },
        /** 2xx body ({ value: [...] }) -> [{ id, title, body, url }]. */
        mapResponse: (respBody) => {
            const list = respBody && Array.isArray(respBody.value) ? respBody.value : [];
            return list.map((pr) => mapAzureDevOpsPull(pr, coords)).filter((p) => p.id !== null);
        },
    };
}

/**
 * Build the Azure DevOps REST "get one pull request by id" curl command.
 * The find (list) endpoint truncates each PR's description to 400 chars, so
 * the existing-PR update path reads the full title/description through this
 * call before rebuilding the body (the run-history block and overflow
 * pointer sit at the end of the description).
 * GET .../pullrequests/{id}?api-version=7.1
 * -- see https://learn.microsoft.com/rest/api/azure/devops/git/pull-requests/get-pull-request
 */
function buildAzureDevOpsGetPrCommand(params) {
    const { pull_request_id: pullRequestId, token, os, shell } = params || {};
    const coords = assertRepoCoords(params, 'get-pull-request');
    const safeToken = assertToken(token);
    const id = String(pullRequestId ?? '').trim();
    if (!/^\d+$/.test(id)) throw new Error('ERROR: VCSModule: a numeric "pull_request_id" is required to build a get-pull-request command.');
    const url = `${repoApiBase(coords)}/pullrequests/${id}?api-version=${API_VERSION}`;

    const buildCurl = (authToken) => [
        `${curlBinary(os)} -sS -X GET`,
        `-u ${shQuote(`:${authToken}`, os, shell)}`,
        `-H ${shQuote('Accept: application/json', os, shell)}`,
        `-w ${shQuote('\n%{http_code}', os, shell)}`,
        shQuote(url, os, shell),
    ].join(' ');

    return {
        provider: 'azure-devops',
        action: 'get-pull-request',
        command: buildCurl(safeToken),
        logSafeCommand: buildCurl(REDACTED),
        interpret: { successStatusRange: [200, 299] },
        /** 2xx body (one pull request) -> { id, title, body, url }. */
        mapResponse: (respBody) => mapAzureDevOpsPull(respBody, coords),
    };
}

/**
 * Build the Azure DevOps REST "update a pull request" curl command (title +
 * description).
 * PATCH .../pullrequests/{id}?api-version=7.1
 * -- see https://learn.microsoft.com/rest/api/azure/devops/git/pull-requests/update
 */
function buildAzureDevOpsUpdatePrCommand(params) {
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
    const url = `${repoApiBase(coords)}/pullrequests/${id}?api-version=${API_VERSION}`;

    const buildCurl = (authToken) => [
        `${curlBinary(os)} -sS -X PATCH`,
        `-u ${shQuote(`:${authToken}`, os, shell)}`,
        `-H ${shQuote('Content-Type: application/json', os, shell)}`,
        `-H ${shQuote('Accept: application/json', os, shell)}`,
        bodyArg.arg,
        `-w ${shQuote('\n%{http_code}', os, shell)}`,
        url,
    ].join(' ');

    return {
        provider: 'azure-devops',
        action: 'update-pull-request',
        command: buildCurl(safeToken),
        logSafeCommand: buildCurl(REDACTED),
        // The request body, for the caller to stage at payload.path before
        // dispatch (see shell-helpers.mjs jsonBodyFromFile).
        payload: bodyArg.payload,
        interpret: { successStatusRange: [200, 299] },
        mapResponse: (respBody) => mapAzureDevOpsPull(respBody, coords),
    };
}

// ---------------------------------------------------------------------------
// Auth self-heal remedy (apra-fleet-5co8.4.2)
// ---------------------------------------------------------------------------
//
// Unlike a GitHub App installation token (minted fresh, server-side, on every
// provision_vcs_auth call), an Azure DevOps PAT is a long-lived secret the
// fleet only ever STORES and REDEPLOYS -- it never mints one. The Azure
// DevOps PAT lifecycle management API requires an Entra (Azure AD) OAuth
// token with admin consent the fleet does not hold (skills/fleet/
// auth-azdevops.md's "PAT Lifetime and Expiry" section). So when the
// REACTIVE self-heal (runner.js's createVcsAuthSelfHealCallback) fires on an
// auth-classified failure, calling provision_vcs_auth again just redeploys
// the SAME dead secret and is expected to fail again -- serverSideReMintable
// is false, and `hint` is the exact operator-facing remedy runner.js prints
// alongside the (still-attempted, still-logged) self-heal call, covering
// both AUTH_EXPIRED (401/TF400813 -- the PAT itself is dead) and AUTH_DENIED
// (403 -- the PAT is valid but scoped too narrowly; TF401019 is a
// repo/permission grant, not a scope, and has no PAT-rotation remedy) since
// the self-heal callback is never told which kind fired -- see
// ./index.mjs's authRemedy doc.
const AUTH_REMEDY_HINT =
    'Azure DevOps PATs cannot be re-minted server-side. If the PAT expired or ' +
    'was revoked: create a new PAT at https://dev.azure.com/ORG/_settings/tokens, ' +
    'then credential_store_set the fleet secret and re-run provision_vcs_auth. ' +
    'If access was denied for insufficient scope: create a PAT with broader ' +
    'scopes per the role/scope table in skills/fleet/auth-azdevops.md, then ' +
    'credential_store_set the fleet secret and re-run provision_vcs_auth.';

const authRemedy = Object.freeze({
    serverSideReMintable: false,
    hint: AUTH_REMEDY_HINT,
});

// ---------------------------------------------------------------------------
// Preflight credential probe (PR channel)
// ---------------------------------------------------------------------------
//
// Without it the preflight only ran git ls-remote for an Azure DevOps member,
// so a missing PAT secret, a PAT with the wrong scope or one minted for
// another organization surfaced hours later at Publish PR. The VCS preflight
// (vcs-auth.mjs createVcsAuthPreflightCallback) now GETs the repository with
// the same labelled credential Publish PR reads, at Sprint Setup.

/**
 * Build the preflight's REST credential probe: GET
 * {org}/{project}/_apis/git/repositories/{repo}?api-version=7.1 -- the
 * cheapest call that needs a PAT valid for this organization with Code
 * (read) access to this repository. Same `-u :<token>` basic auth and
 * `-w` status trailer as the PR builders; the caller passes the
 * {{vcs_token_inline}} placeholder and dispatches through
 * vcs_credential_exec. A 2xx HTML sign-in page (HTTP 203) is judged a
 * refusal by the preflight's shared sign-in rule, never a success.
 * @param {{ repoRef?: object, org?: string, project?: string, repo?: string, token: string, os?: string, shell?: string }} params
 * @returns {{ provider: string, action: string, command: string, logSafeCommand: string, interpret: { successStatusRange: [number, number] } }}
 */
function buildAzureDevOpsCredentialProbeCommand(params) {
    const { token, os, shell } = params || {};
    const coords = assertRepoCoords(params, 'credential-probe');
    const safeToken = assertToken(token);
    const url = `${repoApiBase(coords)}?api-version=${API_VERSION}`;
    const buildCurl = (authToken) => [
        `${curlBinary(os)} -sS -X GET`,
        `-u ${shQuote(`:${authToken}`, os, shell)}`,
        `-H ${shQuote('Accept: application/json', os, shell)}`,
        `-w ${shQuote('\n%{http_code}', os, shell)}`,
        shQuote(url, os, shell),
    ].join(' ');
    return {
        provider: 'azure-devops',
        action: 'credential-probe',
        command: buildCurl(safeToken),
        logSafeCommand: buildCurl(REDACTED),
        interpret: { successStatusRange: [200, 299] },
    };
}

/**
 * The member-specific fix for a failed Azure DevOps credential probe, naming
 * the PAT secret (ctx.secretName -- the sprint's configured Azure DevOps PAT
 * secret -- or the default azdevops_pat) and the organization the member's
 * origin points at. ASCII only; the PAT appears only as the
 * {{secret.NAME}} placeholder.
 * @param {{ availableSecrets?: string[]|null, unavailableSecrets?: Object<string, string>, memberName?: string, repoRef?: { org?: string }|null, local?: boolean, secretName?: string }} [ctx]
 * @returns {string}
 */
function credentialRemedy(ctx = {}) {
    const name = (typeof ctx.secretName === 'string' && ctx.secretName.trim()) ? ctx.secretName.trim() : DEFAULT_PAT_SECRET;
    const member = ctx.memberName || 'MEMBER';
    const org = ctx.repoRef && typeof ctx.repoRef.org === 'string' && ctx.repoRef.org.trim() ? ctx.repoRef.org.trim() : 'ORG';
    const line = `provision_vcs_auth member_name=${member} provider=azure-devops org_url=https://dev.azure.com/${org} pat={{secret.${name}}}`;
    const localNote = ctx.local === true
        ? ' (this member is LOCAL, so the sprint never runs it for you: run it by hand)'
        : '';
    const scopes = `The PAT must be minted for organization '${org}' with Code (Read & write) and Pull Request Threads (Read & write) scopes`;
    const stored = Array.isArray(ctx.availableSecrets) && ctx.availableSecrets.includes(name);
    if (stored) {
        return `Fix: re-provision member '${member}' from the stored PAT secret ${name}: ${line}${localNote}. `
            + `${scopes}; if the refused credential IS that stored entry, create a new PAT at https://dev.azure.com/${org}/_settings/tokens `
            + `and update the ${name} entry (credential_store_set name=${name}) before re-provisioning.`;
    }
    const unusable = ctx.unavailableSecrets?.[name];
    if (unusable) return `Fix: the stored secret ${name} cannot be used now: ${unusable}. Once it can, run ${line}${localNote}.`;
    const why = Array.isArray(ctx.availableSecrets)
        ? `the credential store has no PAT secret named ${name}`
        : `the credential store could not be read to look for the PAT secret ${name}`;
    return `Fix: ${why}; create a PAT at https://dev.azure.com/${org}/_settings/tokens, store it with credential_store_set name=${name}, `
        + `then run ${line}${localNote}. ${scopes}.`;
}

/** The OPTIONAL `credentialProbe` descriptor field (see ./index.mjs). No
 *  expectedUsername: an Azure DevOps helper's username line is not judged
 *  (the PAT is the password; the username is ignored by the service). */
const credentialProbe = Object.freeze({
    build: buildAzureDevOpsCredentialProbeCommand,
    remedy: credentialRemedy,
});

export const AzureDevOpsVCS = Object.freeze({
    name: 'azure-devops',
    extends: 'generic-git',
    rules: Object.freeze({
        [K.AUTH_EXPIRED]: AUTH_EXPIRED,
        [K.AUTH_DENIED]: AUTH_DENIED,
    }),
    extractProviderCode,
    matchesHost,
    capabilitiesForHost,
    // apra-fleet-5co8.1.1: remote-URL -> { org, project, repo, canonical }.
    // An OPTIONAL descriptor hook (see ./index.mjs's REQUIRED EXPORT SHAPE):
    // only providers whose REST identity is not the portable "owner/name"
    // pair need it, which is why it lives here rather than in shared code.
    parseRepoRef,
    // apra-fleet-5co8.1.2: the remedy text for a remote this provider claims
    // but parseRepoRef() rejects. Lives here, not in the caller, so runner.js
    // can raise a provider-specific preflight ERROR with no Azure DevOps
    // literal (or conditional) of its own. The canonical https shape is the
    // one an operator copies out of the Azure DevOps "Clone" dialog; the ssh
    // and legacy visualstudio.com shapes parseRepoRef also accepts are
    // deliberately NOT listed, to keep the remedy a single copyable form.
    repoRefHint: REPO_REF_HINT,
    // apra-fleet-5co8.2.1: OPTIONAL descriptor hook -- see ./index.mjs.
    buildProvisionArgs,
    defaultAuthMode: null,
    // apra-fleet-lzfv.4: this provider's create-pull-request response dialect
    // (pullRequestId + a CONSTRUCTED web URL) -- see above.
    pullRequestResponse,
    // apra-fleet-5co8.4.2: PATs are never re-minted server-side -- see above.
    authRemedy,
    // Preflight judges the labelled PAT on the git channel AND with a REST
    // repository GET (PR channel) -- see credentialProbe above.
    credentialProbe,
    // apra-fleet-lzfv.2: the REST builders. capabilitiesForHost() above now
    // reports canOpenPullRequest:true (apra-fleet-lzfv.5) -- the publish path
    // can dispatch them. Any action not listed here still fails closed with
    // buildVcsCommand()'s typed ERROR.
    builders: Object.freeze({
        'create-pull-request': buildAzureDevOpsCreatePrCommand,
        comment: buildAzureDevOpsCommentCommand,
        'find-pull-request': buildAzureDevOpsFindPrCommand,
        // The list above truncates descriptions; the update path reads the
        // full PR through this before rebuilding its body.
        'get-pull-request': buildAzureDevOpsGetPrCommand,
        'update-pull-request': buildAzureDevOpsUpdatePrCommand,
        'list-comments': buildAzureDevOpsListCommentsCommand,
        'update-comment': buildAzureDevOpsUpdateCommentCommand,
        'delete-comment': buildAzureDevOpsDeleteCommentCommand,
    }),
    // Text limits: Azure DevOps rejected long PR descriptions (its documented
    // description limit is 4000); 3500 keeps a margin, and comments use the
    // same figure until a recorded real-provider probe justifies more --
    // overflow costs extra comments, never text.
    descriptionMaxLength: 3500,
    commentMaxLength: 3500,
    // The REST thread/comment objects carry no browser link (only API
    // _links), so the link is built from the PR's web URL and the THREAD id:
    // the PR page opens a thread with ?_a=overview&discussionId=<threadId>.
    // The create response is the new thread (its id is the thread id); an
    // update response is the comment, so the thread id comes from `ref`.
    commentWebUrl: ({ response, ref, prUrl }) => {
        if (!prUrl || /[?#]/.test(prUrl)) return null;
        const threadId = String((ref && ref.threadId) ?? (response && typeof response === 'object' && Array.isArray(response.comments) ? response.id : '') ?? '');
        return /^\d+$/.test(threadId) ? `${prUrl}?_a=overview&discussionId=${threadId}` : null;
    },
});

export default AzureDevOpsVCS;
