// VCS/LLM auth for fleet-sprint: credential provisioning, credential read-back,
// PR raising, and the reactive/proactive auth self-heal callbacks
// (apra-fleet-3swo.3.1). Moved verbatim out of runner.js -- runner.js re-exports
// every symbol it previously exported from this region, so existing importers of
// fleet-sprint/runner.js resolve unchanged. Behaviour was originally kept
// deliberately identical to the pre-move code (a move-only extraction), but
// apra-fleet-3swo.13 is exactly the "separately-reviewed behaviour PR" that
// note used to point at: it replaced the mojibake provision-result regexes'
// role as the source of truth with structuredContent.ok/.reason
// (provisionOutcome below), keeping the prose regexes only as a fallback for
// a result with no structuredContent at all.
import { ApraFleet } from '@apralabs/apra-fleet-client';
import { buildCreatePrCommand, buildFindPrCommand, buildGetPrCommand, providerImplementsAction, buildUpdatePrCommand, getProviderTextLimits, resolveProvider, capabilities as vcsCapabilities, parseProviderRepoRef, getVcsProvider, resolveVcsAuthProviderForHost, isAuthBackend, VCS_NO_REGISTERED_PROVIDER, DEFAULT_VCS_PROVIDER, PR_DESCRIPTION_MAX_LENGTH } from './vcs-module.mjs';
import { getSeCommands } from './se-os-commands.mjs';
import { resolveMemberTarget } from './member-target.mjs';
import { resultText } from './mcp-result.mjs';
import { LLM_AUTH_SELF_HEAL_REMEDY } from './errors.mjs';
import { resolveVcsPayloadDir, memberPayloadPath, execVcsWithPayload } from './vcs-payload.mjs';
import { publishPrOverflowComments } from './pr-overflow-comments.mjs';
import { classifyPrResponseBody, unmappedPrResponseFailure } from './vcs-providers/index.mjs';
import { describeCredentialUse, credentialFixSuffix, credentialUrlForLog, vcsCredentialExecSelected } from './vcs-credential-use.mjs';

/**
 * Best-effort, GENERIC extraction of an "owner/repo" string from a git remote
 * URL (https, scp-like git@host:owner/repo(.git), or ssh://). Deliberately
 * target-agnostic: fleet-sprint develops many different repos, so the `repos`
 * argument passed to provision_vcs_auth must be DERIVED at runtime from the
 * member's own git remote, never hardcoded to a literal repo name. Returns
 * null on anything unrecognized so the caller can omit `repos` (optional
 * server-side) rather than guess.
 *
 * @param {string|null|undefined} url
 * @returns {string|null}
 */
export function parseOwnerRepoFromRemoteUrl(url) {
    const text = String(url == null ? '' : url).trim();
    if (!text) return null;
    let m = text.match(/^https?:\/\/[^/]+\/([^/]+)\/([^/]+?)(\.git)?\/?$/i);
    if (m) return `${m[1]}/${m[2]}`;
    m = text.match(/^ssh:\/\/[^@/]+@[^/]+\/([^/]+)\/([^/]+?)(\.git)?\/?$/i);
    if (m) return `${m[1]}/${m[2]}`;
    // scp-like syntax, e.g. git@github.com:owner/repo.git
    m = text.match(/^[\w.-]+@[^:]+:([^/]+)\/([^/]+?)(\.git)?\/?$/i);
    if (m) return `${m[1]}/${m[2]}`;
    return null;
}

/**
 * Resolve the `repos` scope for a member's git remote (apra-fleet-5co8.1.2).
 *
 * The two-line-generic parse above cannot express every provider's repository
 * identity: Azure DevOps' is org/project/repo behind a '_git' marker, which
 * the owner/repo regexes score as "unrecognized" (null) and therefore silently
 * drop the repos scope. So the URL is first offered to whichever registered
 * provider CLAIMS its host, via VCSModule.parseProviderRepoRef() -> that
 * provider's own parseRepoRef hook, and only falls back to the generic parse
 * when no provider claims the host or the claiming one has no hook. Every
 * provider-specific rule (legal URL shapes, coordinate names, remedy text)
 * stays in the provider file: this function -- and runner.js as a whole --
 * never names or branches on a provider.
 *
 * A host CLAIMED by a provider whose hook rejects the URL is a different
 * failure from an unrecognized one: the remote is malformed, and proceeding
 * with no scope would provision credentials against the wrong (or no) repo.
 * That case returns a typed `error` naming the shape the provider expects, for
 * the caller to raise as a PREFLIGHT failure -- not a stderr classification.
 *
 * `ref` carries the provider's full coordinate object when one was produced
 * (null otherwise), so a caller can hand it back to that same provider's other
 * hooks -- e.g. buildProvisionArgs, which derives an org URL from it
 * (apra-fleet-5co8.2.1) -- without re-parsing or interpreting it here.
 *
 * @param {string|null|undefined} url
 * @returns {{ repo: string|null, ref: object|null, error: string|null }}
 */
export function parseRepoScopeFromRemoteUrl(url) {
    const text = String(url == null ? '' : url).trim();
    if (!text) return { repo: null, ref: null, error: null };

    const providerRef = parseProviderRepoRef(text);
    if (providerRef && providerRef.error) return { repo: null, ref: null, error: providerRef.error };
    if (providerRef && providerRef.canonical) return { repo: providerRef.canonical, ref: providerRef.ref, error: null };

    return { repo: parseOwnerRepoFromRemoteUrl(text), ref: null, error: null };
}

/**
 * Read the credential-store entry NAMES (never values) currently registered on
 * the hub, for a provider hook that needs to fail fast when the secret it
 * intends to reference as a {{secret.NAME}} placeholder does not exist
 * (apra-fleet-5co8.2.1).
 *
 * Returns null -- not an empty list -- when the store cannot be read or its
 * response cannot be parsed, so a hook can tell "the store definitely lacks
 * this entry" apart from "unknown" and skip the check rather than emit a
 * false, sprint-stopping ERROR. A genuinely missing secret still fails loudly
 * hub-side when placeholder resolution runs.
 *
 * An entry that is there but cannot be used now is in `unavailableSecrets`,
 * with the reason the store gives: storing it again is no remedy then.
 *
 * @param {object} fleetApi
 * @returns {Promise<{ availableSecrets: string[]|null, unavailableSecrets?: Object<string, string> }>}
 */
async function listCredentialStoreNames(fleetApi) {
    if (!fleetApi || typeof fleetApi.credentialStoreList !== 'function') return { availableSecrets: null };
    try {
        const parsed = JSON.parse(resultText(await fleetApi.credentialStoreList()));
        if (!Array.isArray(parsed)) return { availableSecrets: null };
        const unavailable = new Map();
        const availableSecrets = parsed
            // Of a cloud secret and a local one of the same name only the one that is used counts,
            // and one that cannot be used now is not available.
            .map((entry) => {
                if (!entry || typeof entry.name !== 'string') return null;
                if (entry.unavailable) {
                    unavailable.set(entry.name, String(entry.unavailable));
                    return null;
                }
                return !entry.wins || entry.wins === (entry.scope === 'cloud' ? 'cloud' : 'local') ? entry.name : null;
            })
            .filter((name) => name !== null);
        for (const name of availableSecrets) unavailable.delete(name);
        return { availableSecrets, unavailableSecrets: Object.fromEntries(unavailable) };
    } catch {
        return { availableSecrets: null };
    }
}

/**
 * A remote URL safe to quote in a log line: the userinfo of a scheme'd URL
 * (`https://user:TOKEN@host/...` -- git prints an embedded credential
 * verbatim) becomes `***`. scp-like `git@host:path` is left as is: `git` is
 * the login name, not a secret.
 * @param {string} url
 * @returns {string}
 */
export function redactUrlUserinfo(url) {
    // Driven by "://" with a one-char lookbehind: scanning for a scheme run
    // first rescans it from every start position (quadratic on long text).
    return String(url ?? '').replace(/(?<=[a-z0-9+.-]):\/\/[^/@\s]*@/gi, '://***@');
}

/**
 * Build the provision_vcs_auth arguments for a member, dispatched through the
 * resolved provider's OPTIONAL buildProvisionArgs hook (apra-fleet-5co8.2.1).
 *
 * A provider with no hook gets `base` verbatim -- the GitHub-App-shaped
 * `git_access`/`repos` arguments this function has always sent -- so nothing
 * changes for GitHub or any other existing provider. A provider WITH a hook
 * owns its own argument shape entirely, including which credential-store entry
 * it references and what remedy text a missing one prints. No provider name,
 * no auth-mode knowledge and no raw credential value appears here.
 *
 * `remoteUrl` / `remoteReadError` are passed through so a hook can (a) bind
 * the credential to the host the member actually pushes to and (b) word an
 * underivable-org error by its real cause -- an unreadable remote is not a
 * malformed one. A hook may also return a `note`, logged verbatim: an
 * advisory the operator should see (e.g. an ssh remote the PAT cannot
 * serve) that is NOT a failure.
 *
 * apra-fleet-qeq1.9: a hook may also answer `{ skip: true }` -- "this
 * provider has nothing to provision for THIS request, proceed on the
 * credential already deployed". That is a third answer, distinct from both
 * `args` (dispatch these) and `error` (fail): a provider whose credential is
 * deployed out of band and carries no scope axis has no meaningful
 * just-in-time re-provision to run, and forcing a doomed one would abort the
 * very call it is supposed to enable. Reported to the caller as a `null`
 * return -- no provider ever legitimately produces null `args`, and the
 * no-hook path above returns `base`, so null is unambiguous. The skip is
 * never silent: a hook taking it should also return a `note`, logged below
 * exactly like any other advisory.
 *
 * @param {{ provider: string, base: object, repoRef: object|null, fleetApi: object,
 *           secretName?: string, remoteUrl?: string, remoteReadError?: string|null,
 *           log?: Function, logPrefix?: string }} ctx
 * @returns {Promise<object|null>} the arguments to send, or null to skip provisioning entirely
 */
async function buildProvisionArgsForProvider({ provider, base, repoRef, fleetApi, secretName, remoteUrl, remoteReadError, log = () => {}, logPrefix = '' }) {
    const impl = getVcsProvider(provider);
    if (!impl || typeof impl.buildProvisionArgs !== 'function') return base;

    const storeNames = await listCredentialStoreNames(fleetApi);
    const built = impl.buildProvisionArgs({ base, repoRef, ...storeNames, secretName, remoteUrl, remoteReadError });
    if (built && typeof built.error === 'string') throw new Error(built.error);
    const skipped = !!(built && built.skip === true);
    if (!built || (!skipped && (!built.args || typeof built.args !== 'object'))) {
        throw new Error(`ERROR: VCS provider '${provider}' returned no provision arguments for member '${base.member_name}'.`);
    }
    if (typeof built.note === 'string' && built.note.trim()) {
        log(`${logPrefix}: note: ${built.note.trim()}`);
    }
    return skipped ? null : built.args;
}

// apra-fleet-3swo.13: provision_vcs_auth / provision_llm_auth used to be
// classified by matching a leading status emoji on the prose summary above
// (check mark = success, cross mark = failure, star = the LLM-auth
// local-member skip marker). The server retired those emoji -- src/tools/
// provision-auth.ts and src/tools/provision-vcs-auth.ts now emit ASCII
// [OK]/[FAIL]/[SKIP] prose -- and wrapTool() (src/services/tool-registry.ts)
// never sets `isError` on any path, so that prose/isError test had gone
// permanently false: a FAILED provision silently read as a success. Both
// tools now also return a `structuredContent` half (ProvisionAuthStructured
// / ProvisionVcsAuthStructured -- see packages/apra-fleet-client/src/client/
// api.mjs) with a machine-readable `ok`/`reason` pair that stays safe to
// branch on regardless of any future prose wording change. Read THAT when
// present; only fall back to the old prose/isError heuristic for a result
// that carries no structuredContent at all (e.g. a test double that mocks a
// bare `{ content }` shape).
function provisionOutcome(result, text) {
    const structured = result && result.structuredContent;
    if (structured && typeof structured.ok === 'boolean') {
        return { ok: structured.ok, reason: typeof structured.reason === 'string' ? structured.reason : null };
    }
    return {
        ok: !((result && result.isError) || /^\[FAIL\]/.test(String(text == null ? '' : text).trim())),
        reason: null,
    };
}

// Shared provisioning core used by BOTH the REACTIVE onAuthFailure self-heal
// (createVcsAuthSelfHealCallback) and the PROACTIVE preflight
// (createVcsAuthPreflightCallback) -- one call shape, one owner/repo
// derivation, one success/failure text-parsing rule, so the two paths can
// never drift on what "provisioned" means.
//
// Returns the newly-provisioned credential's `expiresAt` (a Date, or null
// when the response carries no expiry metadata -- PAT-mode credentials never
// expire) so a caller can cache it and skip a future redundant call.
//
// `gitAccess` defaults to DEFAULT_SYNC_GIT_ACCESS ('push') -- the shared
// self-heal/preflight callers below NEVER override it. The only callers
// permitted to pass a higher level ('push+pr') are the two PR-raising call
// sites (Publish PR, finalizeAbort), each via provisionPrCapableAuthForMember,
// invoked immediately before their PR-creation dispatch -- never at sprint
// setup, never from this shared self-heal/preflight path. See
// apra-fleet-tfx.8 and the just-in-time credential-scoping ADR
// (docs/adr-server-never-acts-on-repo.md) for the rogue-dispatch blast-radius
// rationale: widening this default would give every member standing
// pull_requests:write for the whole sprint.
//
// DEFAULT_SYNC_GIT_ACCESS is exported (not just a bare literal) so the Sync-
// step workflows-permission preflight below (apra-fleet-2wdc.6) can assert
// against the SAME value this function actually requests, rather than
// duplicating the 'push' literal and risking the two silently drifting apart.
export const DEFAULT_SYNC_GIT_ACCESS = 'push';

// GitHub App access levels that request the 'workflows' permission -- mirrors
// src/services/github-app.ts's mapAccessLevel() table (apra-fleet-2wdc.1):
// push, push+pr, admin and full carry it; read, issues and security do not. Duplicated
// here, not imported, because fleet-sprint is the GENERIC engine
// (docs/generic-engine-boundary.md) and a sprint run can target ANY fleet
// server, not necessarily one built from this same checkout.
//
// Being a hand-maintained copy, this set cannot by itself catch a regression
// in mapAccessLevel(): a change there would just leave this stale and silently
// wrong. The guard is therefore on the SERVER side, where both halves are
// readable at once -- tests/workflows-access-level-table-parity.test.ts parses
// this literal out of this file and asserts it matches mapAccessLevel()'s
// table exactly, so editing one without the other fails the server suite.
// That test is the reason this copy is safe to keep; do not delete it.
const GITHUB_ACCESS_LEVELS_WITH_WORKFLOWS = new Set(['push', 'push+pr', 'admin', 'full']);

/**
 * Pure lookup: does GitHub App access level `gitAccess` carry the 'workflows'
 * permission? See GITHUB_ACCESS_LEVELS_WITH_WORKFLOWS above for the table this
 * mirrors and why it is a local copy.
 * @param {string} gitAccess
 * @returns {boolean}
 */
export function accessLevelGrantsWorkflowsPermission(gitAccess) {
    return GITHUB_ACCESS_LEVELS_WITH_WORKFLOWS.has(gitAccess);
}

/**
 * @param {{ fleetApi: object, command: Function, member: string, log?: Function, logPrefix: string, gitAccess?: string, resolvedProvider?: { provider: string, authMode: string|null } }} opts
 * @returns {Promise<{ expiresAt: Date|null, repo: string|null }>}
 */
/**
 * Map a member's git remote URL onto the VCS provider that hosts it, using the
 * SAME registry that answers every other host question (vcs-module.mjs's
 * capabilities() for the host parse, then resolveVcsAuthProviderForHost() for
 * the claim). Returns the provider NAME, or null when the URL has no host or no
 * registered AUTH BACKEND claims it -- provisioning credentials against an
 * unclaimed host would be a guess, not a detection.
 *
 * Note which resolver this uses. resolveVcsAuthProviderForHost() (not the
 * capabilities-axis resolveVcsProviderForHost()) asks each provider its
 * ANCHORED auth matcher and never falls back to the 'generic-git' catch-all.
 * That distinction is the whole point here: the caller below mints a real push
 * credential from whatever this returns, and GitHub's capabilities-axis
 * matchesHost() is a deliberate substring test for GitHub Enterprise Server,
 * which would otherwise let 'mygithubmirror.attacker.io' claim the credential.
 * See vcs-providers/github.mjs's matchesHostForAuth().
 *
 * @param {unknown} remoteUrl
 * @returns {string|null}
 */
function detectVcsProviderFromRemote(remoteUrl) {
    const { host } = vcsCapabilities(remoteUrl);
    if (!host) return null;
    const impl = resolveVcsAuthProviderForHost(host);
    return (impl && impl.name) || null;
}

/**
 * Typed error code for a sprint whose repository is served by one VCS
 * provider while the PR-raising member is registered for another. Stable, so
 * log readers and tests match it, not prose.
 */
export const VCS_PROVIDER_MISMATCH = 'vcs_provider_mismatch';

/**
 * Sprint Setup check: the PR-raising member's REGISTERED vcsProvider must be
 * the provider that serves the sprint repository's origin remote. A mismatch
 * is refused here, before any dispatch, with one typed ERROR naming the repo
 * provider, the member, its registered provider and the fix -- instead of a
 * credential mint for the wrong provider (fed a repository name it cannot
 * parse) at setup and an unrelated credential remedy at Publish PR.
 *
 * Reads the member record first and the origin remote only when the member
 * has a registered provider. Never refuses on missing information: a member
 * with no registered provider keeps the detect-from-remote path, and an
 * unreadable record or remote, or a host no auth provider claims, is left to
 * the paths that already report those.
 *
 * @param {{ callTool: Function, command: Function, member: string, remoteMember?: string, log?: Function }} opts
 *   `member` raises the PR; `remoteMember` is the git-capable member whose
 *   `origin` is the sprint repository (defaults to `member`).
 * @returns {Promise<{ checked: boolean, repoProvider?: string, memberProvider?: string }>}
 * @throws {Error} code VCS_PROVIDER_MISMATCH on a mismatch
 */
export async function assertPrMemberProviderMatchesRepo({ callTool, command, member, remoteMember, log = () => {} }) {
    if (typeof callTool !== 'function' || !member) return { checked: false };
    let record = null;
    try {
        record = await readMemberRecord(member, new ApraFleet({ callTool }));
    } catch (err) {
        log(`[Sprint Setup] could not read member '${member}' to compare its VCS provider with the repository's (continuing): ${err && err.message ? err.message : String(err)}`);
        return { checked: false };
    }
    const memberProvider = record && typeof record.vcsProvider === 'string' && getVcsProvider(record.vcsProvider) ? record.vcsProvider : null;
    if (!memberProvider) return { checked: false };
    const from = remoteMember || member;
    let remoteUrl = '';
    try {
        const res = await command('git remote get-url origin', { member_name: from, silent: true, failSoft: true });
        remoteUrl = res && res.ok ? String(res.output || '').trim() : '';
    } catch { /* unreadable: nothing to compare */ }
    const repoProvider = remoteUrl ? detectVcsProviderFromRemote(remoteUrl) : null;
    if (!repoProvider) return { checked: false };
    if (repoProvider === memberProvider) return { checked: true, repoProvider, memberProvider };
    const err = new Error(
        `Sprint Setup: ERROR ${VCS_PROVIDER_MISMATCH}: the sprint repository '${redactUrlUserinfo(remoteUrl)}' is served by VCS provider '${repoProvider}', `
        + `but the PR-raising member '${member}' is registered for VCS provider '${memberProvider}'. `
        + `No '${memberProvider}' credential is minted for a '${repoProvider}' repository. `
        + `Fix: register member '${member}' for '${repoProvider}', or choose a member registered for '${repoProvider}' as the backlog (PR-raising) member, then relaunch.`,
    );
    err.message = err.message.replace(/[^\x20-\x7e]+/g, ' ');
    err.code = VCS_PROVIDER_MISMATCH;
    err.repoProvider = repoProvider;
    err.memberProvider = memberProvider;
    throw err;
}

async function provisionVcsAuthForMember({ fleetApi, command, member, log = () => {}, logPrefix, gitAccess = DEFAULT_SYNC_GIT_ACCESS, azdevopsPatSecretName, remoteUrlOverride, resolvedProvider, refuseLocalNonReMintable = false }) {
    let repos;
    let derivedRepo = null;
    let derivedRef = null;
    // Reading the remote is best-effort (a failure here just means no explicit
    // repos scope), but PARSING it is not: a malformed remote on a host some
    // provider claims is a preflight ERROR that must escape this function
    // rather than be swallowed by the read's catch -- hence the parse sits
    // outside the try. See parseRepoScopeFromRemoteUrl (apra-fleet-5co8.1.2).
    let remoteUrl = '';
    let remoteReadFailed = false;
    let remoteReadError = null;
    // apra-fleet-8zr3-adjacent: a caller that already resolved the sprint's
    // origin remote via a real git-capable member (e.g. Publish PR's
    // publishGitMember) passes it here instead of making THIS function shell
    // out its own 'git remote get-url origin' to `member` -- which matters
    // when `member` is backlogMember and may be a git-less/shared member
    // with no checkout to read a remote from at all. Skips the read entirely,
    // never the parse below.
    if (remoteUrlOverride) {
        remoteUrl = String(remoteUrlOverride).trim();
    } else {
        try {
            const remoteRes = await command('git remote get-url origin', { member_name: member, silent: true, failSoft: true });
            remoteUrl = remoteRes && remoteRes.ok ? String(remoteRes.output || '').trim() : '';
            if (!remoteUrl) {
                // A non-ok / empty read is not a parse failure either: keep
                // the reason so a provider hook that needs the remote can
                // say "could not be read" instead of "not a recognized URL".
                const detail = remoteRes && !remoteRes.ok
                    ? String(remoteRes.error || remoteRes.output || 'git remote get-url origin failed').trim()
                    : 'git remote get-url origin printed nothing';
                remoteReadError = detail || 'git remote get-url origin printed nothing';
            }
        } catch (remoteErr) {
            remoteReadFailed = true;
            remoteReadError = remoteErr.message;
            log(`${logPrefix}: failed to read member '${member}' git remote to derive 'repos' (continuing without an explicit repos scope): ${remoteErr.message}`);
        }
    }
    if (!remoteReadFailed) {
        const scope = parseRepoScopeFromRemoteUrl(remoteUrl);
        if (scope.error) {
            throw new Error(`${logPrefix}: cannot provision VCS auth for member '${member}': ${scope.error}`);
        }
        derivedRef = scope.ref;
        if (scope.repo) {
            repos = [scope.repo];
            derivedRepo = scope.repo;
        } else {
            // remoteUrlOverride, when supplied, may belong to a DIFFERENT
            // member/repo than `member` -- see the caller-note above -- so
            // this log deliberately does not claim the URL is `member`'s own.
            const remoteSource = remoteUrlOverride ? 'the supplied remote URL' : `member '${member}' git remote`;
            log(`${logPrefix}: could not derive an owner/repo from ${remoteSource} (raw: '${redactUrlUserinfo(remoteUrl)}'); calling provision_vcs_auth without an explicit repos scope.`);
        }
    }

    // apra-fleet-647.1.2.1: provider and auth-mode are resolved from the
    // member's own persisted vcsProvider (VCSModule.resolveProvider), never
    // hardcoded here -- resolveProvider throws its own typed "ERROR:" for a
    // member with no registered provider rather than silently defaulting to
    // GitHub. `authMode` is provider-owned (github: 'github-app'; other
    // providers: null, no separate mode axis) and is only forwarded as
    // `<provider>_mode` when non-null, matching provision_vcs_auth's own
    // `github_mode` field name for the one provider that has one today.
    // apra-fleet-5co8.13: a caller that already resolved the provider (e.g.
    // the self-heal callback's authRemedy hint lookup) can thread it through
    // via `resolvedProvider`, saving a second member_detail round trip. Falls
    // back to this function's own lookup when not supplied.
    //
    // LAYER 2 -- dispatch-time self-heal. resolveProvider() throws for a member
    // registered with NO vcsProvider at all, which is exactly the state
    // register_member could leave a fully dispatch-capable member in before
    // registration-time detection landed. For every such member ALREADY
    // registered, that throw arrives reactively -- typically hours into an
    // unattended sprint, on the first push -- and no amount of retrying can heal
    // it, because the self-heal path itself dies on the same lookup.
    //
    // So: when the registry has nothing, fall back to `remoteUrl` -- the remote
    // this function already read/received above for the repos scope (never a
    // second dispatch). That URL is `member`'s own git remote ONLY when no
    // `remoteUrlOverride` was supplied; when it was, the detected provider is
    // still correct for provisioning `member` against that URL's host, but the
    // URL itself may not be `member`'s own remote. The host is mapped through
    // the SAME provider registry every other host decision goes through, so no
    // provider literal appears here, and a host claimed only by the generic-git
    // catch-all is deliberately NOT accepted.
    //
    // No separate persistence call is needed: fleetApi.provisionVcsAuth() below
    // already writes vcsProvider back to the member registry as an existing side
    // effect, so the very next lookup for this member resolves normally.
    //
    // An unreadable or unrecognized remote re-throws the ORIGINAL error -- that
    // is a real failure with nothing to detect, and must stay loud. So does
    // every OTHER way resolveProvider() can fail. Only the one failure that
    // carries VCS_NO_REGISTERED_PROVIDER is self-healable, and it is matched by
    // that stable code rather than by its message text.
    let provider;
    let authMode;
    // PR-raising (push+pr) calls act on the TARGET repo, so the provider whose
    // host serves that remote wins over the member's registered one: a
    // GitHub-registered backlog member publishing a bitbucket.org sprint must
    // use Bitbucket's provider (and its own credential label), never mint a
    // GitHub credential for a Bitbucket repo. Only an anchored auth-provider
    // host match counts (detectVcsProviderFromRemote); anything else keeps
    // the registry answer.
    const hostProvider = (gitAccess === 'push+pr' && !resolvedProvider && !remoteReadFailed && remoteUrl)
        ? detectVcsProviderFromRemote(remoteUrl)
        : null;
    let registeredMismatch = null;
    try {
        ({ provider, authMode } = resolvedProvider || await resolveProvider(member, { fleetApi }));
        if (hostProvider && hostProvider !== provider) {
            registeredMismatch = provider;
            provider = hostProvider;
            const impl = getVcsProvider(provider);
            authMode = isAuthBackend(impl) ? impl.defaultAuthMode : null;
            log(`${logPrefix}: member '${member}' is registered for VCS provider '${registeredMismatch}', but the target remote is served by '${provider}'; using '${provider}' for this pull-request call.`);
        }
    } catch (resolveErr) {
        if (!resolveErr || resolveErr.code !== VCS_NO_REGISTERED_PROVIDER) throw resolveErr;
        const detected = (!remoteReadFailed && remoteUrl)
            ? detectVcsProviderFromRemote(remoteUrl)
            : null;
        if (!detected) throw resolveErr;
        provider = detected;
        const impl = getVcsProvider(provider);
        authMode = isAuthBackend(impl) ? impl.defaultAuthMode : null;
        const remoteSource = remoteUrlOverride ? 'the supplied remote URL' : 'its git remote';
        log(`${logPrefix}: member '${member}' had no registered VCS provider; detected '${provider}' from ${remoteSource} and will provision it now`);
    }
    // A caller that could not run its own local-member check (e.g. the
    // self-heal whose provider lookup failed) asks for it here, now that the
    // provider is known. Fails CLOSED -- see assertNotLocalNonReMintable.
    if (refuseLocalNonReMintable) {
        await assertNotLocalNonReMintable({ fleetApi, member, provider });
    }
    // apra-fleet-5co8.2.1: the argument shape itself is now provider-owned.
    // What follows is the DEFAULT (GitHub-App) shape; a provider that declares
    // a buildProvisionArgs hook replaces it wholesale -- see
    // buildProvisionArgsForProvider above.
    const provisionArgs = await buildProvisionArgsForProvider({
        provider,
        base: {
            member_name: member,
            provider,
            ...(authMode ? { [`${provider}_mode`]: authMode } : {}),
            git_access: gitAccess,
            ...(repos ? { repos } : {}),
        },
        repoRef: derivedRef,
        fleetApi,
        secretName: azdevopsPatSecretName,
        remoteUrl,
        remoteReadError,
        log,
        logPrefix,
    });
    // apra-fleet-qeq1.9: the hook answered "nothing to provision for this
    // request" (see buildProvisionArgsForProvider's own doc for the null
    // contract). Dispatch nothing, claim no new expiry -- the credential in
    // place is whatever it already was -- and still hand back the derived
    // repo, which is the other half of this function's return contract and is
    // what the PR-raising call sites need to build their command.
    //
    // `provider` + `provisionSkipped` are returned too: with no
    // provision_vcs_auth call, a member that had no registered vcsProvider
    // (detected from its remote above) is never persisted, so a caller's
    // later resolveProvider() would throw VCS_NO_REGISTERED_PROVIDER. And a
    // skipped provision means the credential exists only if an operator
    // deployed it, so its absence is an operator fix, not an internal fault.
    // Backstop for the PR path, provider-neutral: a provider whose credential
    // the fleet cannot mint (authRemedy.serverSideReMintable === false) has
    // nothing to widen at push+pr, and a provision_vcs_auth call would only
    // rewrite the member's helper and run the server's legacy-credential
    // migration -- on a local member that is the operator's own credential,
    // possibly under another label or at host scope. Never dispatch it from
    // the PR path, even when the provider's own hook did not answer skip.
    const prPathNonMintable = gitAccess === 'push+pr' && (() => {
        const impl = getVcsProvider(provider);
        return !!(impl && impl.authRemedy && impl.authRemedy.serverSideReMintable === false);
    })();
    if (provisionArgs === null || prPathNonMintable) {
        log(`${logPrefix}: provider '${provider}' has nothing to re-provision for member '${member}'; continuing on its already-deployed credential without calling provision_vcs_auth.`);
        return { expiresAt: null, repo: derivedRepo, provider, provisionSkipped: true };
    }
    // A member holds one VCS credential: provisioning the host's provider
    // here would revoke the credential of the provider it is registered for
    // (provision_vcs_auth swaps labels) and break that provider's sprints.
    // Refuse with a typed error instead; the PR callers degrade on it.
    if (registeredMismatch) {
        const mismatchErr = new Error(`member '${member}' is registered for VCS provider '${registeredMismatch}', which does not serve this '${provider}' remote; not provisioning '${provider}' on it, because that would revoke the member's '${registeredMismatch}' credential. Use a backlog member dedicated to '${provider}' for this repository.`);
        mismatchErr.code = VCS_PROVIDER_MISMATCH;
        throw mismatchErr;
    }
    // apra-fleet-d1pk.3: a missing secret comes back at once as reason
    // credential_missing. non_interactive says so to an older server, which
    // would otherwise open a prompt in an unattended sprint.
    const provisionRes = await fleetApi.provisionVcsAuth({ ...provisionArgs, non_interactive: true });
    const provisionText = resultText(provisionRes);
    // provision_vcs_auth NEVER throws on failure -- it reports failure via
    // structuredContent.ok === false (apra-fleet-3swo.13; see
    // provisionOutcome above). A failed provision must never be allowed to
    // report success: doing so burns the one-shot self-heal and logs a lie.
    const outcome = provisionOutcome(provisionRes, provisionText);
    // No provider app exists on this fleet server, so nothing can be minted: a
    // credential of this provider the member already has is used as it is (the
    // server picks it by URL and refuses one that does not cover the repo).
    // ONLY this reason -- a failed mint never falls back to another credential.
    let remedy = '';
    if (!outcome.ok && outcome.reason === 'app_not_configured') {
        let record = null;
        try {
            record = await readMemberRecord(member, fleetApi);
        } catch { /* unknown: reported like a member with no credential */ }
        const deployed = (record && Array.isArray(record.vcsCredentials) ? record.vcsCredentials : [])
            .filter((c) => c && c.provider === provider && !c.removalPending
                // The server renews a sign-in from a live secret at the next dispatch, also after it expired.
                && (c.liveSecret || !(Date.parse(c.expiresAt) <= Date.now())));
        if (deployed.length > 0) {
            const existingCredential = deployed.map((c) => `label '${c.label}', scope ${redactUrlUserinfo(c.scopeUrl) || 'unknown'}`).join('; ');
            log(`${logPrefix}: no '${provider}' app is configured on the fleet server; going on with the credential recorded on member '${member}' (${existingCredential}), as far as its scope covers the repository.`);
            const expiries = deployed.filter((c) => !c.liveSecret).map((c) => Date.parse(c.expiresAt)).filter((t) => !Number.isNaN(t));
            return { expiresAt: expiries.length > 0 ? new Date(Math.min(...expiries)) : null, repo: derivedRepo, provider, provisionSkipped: true, existingCredential };
        }
        const impl = getVcsProvider(provider);
        if (impl && impl.existingCredentialRemedy) remedy = ` -- ${impl.existingCredentialRemedy.setup}`;
    }
    if (!outcome.ok) {
        throw new Error(`provision_vcs_auth failed for member '${member}': ${provisionText || '(no detail)'}${remedy}`);
    }

    // (apra-fleet-3swo.7.5) Credential expiry comes from the STRUCTURED half of
    // the provision result -- `structuredContent.expiresAt`, an ISO timestamp or
    // null (ProvisionVcsAuthFields in src/tools/provision-vcs-auth.ts) -- and is
    // no longer regex-scraped out of the prose summary by a dedicated prose
    // scraper -- that scraper was retired by the facade-pin removal task
    // (apra-fleet-3swo.7.15).
    //
    // Deliberately inlined rather than factored into a named helper: this
    // module's top-level declarations are pinned symbol-for-symbol by the facade
    // enumeration in test/vcs-auth-extraction-facade.test.mjs, so ADDING a
    // top-level name here turns that gate red exactly as removing one would --
    // and editing that enumeration belongs to the facade-pin task, not this one.
    //
    // The null semantics are preserved EXACTLY, because both the preflight
    // freshness cache and the server's own checkVcsTokenExpiry read null as "no
    // expiry tracked -> OK": an absent, non-string or unparseable value becomes
    // null, never a NaN Date. That last case is load-bearing -- a truthy NaN
    // Date would make every expiring-soon comparison false and silently disable
    // the preflight refresh, the same trap the retired scraper's Number.isNaN
    // guard existed to avoid.
    const rawExpiresAt = provisionRes && provisionRes.structuredContent
        ? provisionRes.structuredContent.expiresAt
        : null;
    const provisionedExpiry = typeof rawExpiresAt === 'string' && rawExpiresAt.trim() !== ''
        ? new Date(rawExpiresAt)
        : null;
    // The repo scope the server actually deployed, from the structured
    // provider metadata (`structuredContent.metadata.repos`, a comma-separated
    // owner/repo list). null when absent means "not repo-scoped" (provider-
    // wide), which the preflight cache reads as covering every repo. Inlined
    // for the same facade-pin reason as the expiry parse above.
    const rawMetadata = provisionRes && provisionRes.structuredContent ? provisionRes.structuredContent.metadata : null;
    const rawScope = rawMetadata && typeof rawMetadata.repos === 'string' ? rawMetadata.repos : null;
    const scopeList = rawScope === null ? [] : rawScope.split(',').map((r) => r.trim()).filter(Boolean);
    return {
        expiresAt: provisionedExpiry && !Number.isNaN(provisionedExpiry.getTime()) ? provisionedExpiry : null,
        repo: derivedRepo,
        scopeRepos: scopeList.length > 0 ? scopeList : null,
    };
}

// Narrowly-scoped, PR-capable provisioning. This is the ONLY call path in
// runner.js permitted to request git_access: 'push+pr' -- callers must be
// exactly the two PR-raising call sites (Publish PR, finalizeAbort), invoked
// immediately before their PR-creation dispatch, never at sprint setup and
// never from the shared self-heal/preflight path above (which always stays
// on 'push'). See the just-in-time credential-scoping rationale on
// provisionVcsAuthForMember above.
//
// Also returns the 'owner/repo' this call derived from the member's own git
// remote (same derivation provisionVcsAuthForMember already performs to
// scope the mint) -- reusing it here means the PR-raising call sites never
// need a SECOND `git remote get-url origin` dispatch of their own just to
// learn the repo VCSModule needs to build the PR-creation command.
/**
 * @param {{ fleetApi: object, command: Function, member: string, log?: Function, logPrefix: string }} opts
 * @returns {Promise<{ expiresAt: Date|null, repo: string|null }>}
 */
export async function provisionPrCapableAuthForMember({ fleetApi, command, member, log = () => {}, logPrefix, remoteUrlOverride }) {
    return provisionVcsAuthForMember({ fleetApi, command, member, log, logPrefix, gitAccess: 'push+pr', remoteUrlOverride });
}

// Default credential label provision_vcs_auth deploys under when no explicit
// `label` is passed (src/tools/provision-vcs-auth.ts: `label = input.label ??
// input.provider`) -- the PR-raising call sites never pass a label either, so
// the deployed git-credential-helper file is always
// $HOME/.fleet-git-credential-<DEFAULT_VCS_PROVIDER> on POSIX (src/os/linux.ts
// gitCredentialHelperWrite), and
// $env:USERPROFILE\.fleet-git-credential-<DEFAULT_VCS_PROVIDER>.bat on Windows
// (src/os/windows.ts:279-294).
//
// (apra-fleet-3swo.4.10) Kept as a named constant rather than a second
// independently-hardcoded 'github' string literal: derives from
// vcs-providers/index.mjs's DEFAULT_VCS_PROVIDER, the SAME single source of
// truth vcs-module.mjs's classifyFailure()/resolveVcsProviderForHost() fall
// back to -- so this label default and the rest of the codebase's "which
// provider when nothing else is known" answer can never independently drift.
// Value is unchanged ('github') -- this is a routing fix, not a behavior
// change.
//
// REACHABILITY (recorded here so a future reader does not have to redo this
// analysis): this fallback name is defensive, not normally live. Both call
// sites below (raiseVcsPrForMember) always resolve a real `provider` via
// resolveProvider() BEFORE ever consulting vcsCredentialLabelForProvider(),
// and that call only succeeds after provisionPrCapableAuthForMember() has
// already run to completion -- which either used an already-registered
// provider or self-healed by detecting one from the member's git remote and
// persisting it server-side (provisionVcsAuthForMember's VCS_NO_REGISTERED_
// PROVIDER branch; see its own comment). resolveProvider() itself NEVER
// returns a falsy provider on success -- it throws VCS_NO_REGISTERED_PROVIDER
// instead (vcs-module.mjs) -- so by the time vcsCredentialLabelForProvider()
// runs in this file's real call graph, `provider` is always a genuine,
// resolved name and this fallback never fires. It exists purely so a FUTURE
// caller (or a refactor that loosens resolveProvider()'s contract) degrades
// to a named, documented default instead of `undefined`/`'undefined'`.
const DEFAULT_VCS_CREDENTIAL_LABEL = DEFAULT_VCS_PROVIDER;

// The credential-helper label provision_vcs_auth deploys a member's VCS
// credential under, for the PR-raising call sites to read it back from:
// `label = input.label ?? input.provider` server-side, and no fleet-sprint
// caller (neither the shared GitHub-App-shaped arguments in
// provisionVcsAuthForMember nor a provider's buildProvisionArgs hook) ever
// sends an explicit `label`, so the label IS the provider name -- 'github'
// -> $HOME/.fleet-git-credential-github, 'azure-devops' ->
// $HOME/.fleet-git-credential-azure-devops, etc. A member with no resolvable
// provider keeps the historical default (DEFAULT_VCS_PROVIDER, 'github') --
// see the reachability note above for why this branch is defensive-only.
/**
 * @param {string|null|undefined} provider
 * @returns {string}
 */
export function vcsCredentialLabelForProvider(provider) {
    const name = typeof provider === 'string' ? provider.trim() : '';
    return name || DEFAULT_VCS_CREDENTIAL_LABEL;
}

// Typed marker returned by finalizeAbort() (and logged by the Publish PR step)
// when the callTool-absent graceful-degradation path is taken: PR creation was
// intentionally skipped because no MCP client was wired to mint the push+pr
// credential VCSModule needs, NOT because a PR-creation attempt failed. Callers
// (and tests) can discriminate this benign skip from a genuine PR failure by
// this exact reason string. See apra-fleet-tfx.8.1.
export const PR_SKIPPED_NO_MCP_CLIENT = 'pr-skipped-no-mcp-client';

// Builds the member-bound command that RUNS the deployed git-credential-helper
// and the human-readable descriptor used in this function's error messages
// (the descriptor must stay readable -- the Windows command itself is an
// opaque base64 blob).
//
// SHELL CONTRACT (confirmed, not assumed -- apra-fleet-ot2z.1):
//   execute_command hands the caller's string to
//   cmds.wrapPidCapture(cmds.wrapInWorkFolder(folder, cmd)) and then straight
//   to the strategy's execCommand (src/tools/execute-command.ts:273 ->
//   src/services/ssh.ts execCommand, which does NO shell branching of its
//   own). wrapInWorkFolder/wrapPidCapture (src/os/windows.ts:328-335) still
//   emit RAW PowerShell text (`Set-Location "<folder>"; ...`,
//   `Write-Output "FLEET_PID:$pid"; ...`), NOT shell-normalized/encoded --
//   they are NOT wrapped with -EncodedCommand, so on a Windows member whose
//   sshd default shell is cmd.exe (not PowerShell) that outer wrapping is
//   still garbage regardless of what this function returns. This function's
//   own return value (the inner payload wrapPidCapture/wrapInWorkFolder wrap
//   around) IS explicitly -EncodedCommand and is valid to launch from either
//   PowerShell or cmd.exe on its own -- but that only protects the inner
//   payload, not the outer Set-Location/Write-Output wrapper the codebase
//   composes around it. Correctness end-to-end still depends on the target
//   member's default shell being PowerShell.
//   TODO: normalize wrapInWorkFolder/wrapPidCapture (and
//   gitCredentialHelperWrite/gitCredentialHelperRemove/deploySSHPublicKey,
//   which have the same raw-PowerShell issue on the write side) through a
//   single shell-detecting wrapper so the whole composite string -- not just
//   this function's inner payload -- is shell-agnostic.
//
// WHY $env:USERPROFILE AND NOT A JS-RESOLVED HOME PATH: the WRITE side
// (src/os/windows.ts:289 gitCredentialHelperWrite) writes the helper to
// `"$env:USERPROFILE\.fleet-git-credential-<label>.bat"` -- expanded ON THE
// MEMBER at write time. The read must resolve the home directory the same way
// the write did, or an independently-probed home could point somewhere the
// file was never written. This mirrors member-home.ts probeCommandFor(), which
// likewise resolves the OS in JS and interpolates a shell-appropriate string
// that still contains $env:USERPROFILE.
// RUNNER-WIDE POSIX-EXPANSION SWEEP (apra-fleet-ot2z.1, WORK item 2): every
// runner.js string passed to command()/execute_command was audited for `$VAR`,
// `~/`, backticks, `$( )` and POSIX-only shell plumbing (`&&`/`||` chains,
// `2>/dev/null`, `test -f`, pipes). Result: the credential read below was the
// ONLY member-bound string carrying a shell expansion. The surviving `$`
// occurrences in this file are all justified in place --
//   - NOT_DONE_STATUSES (~line 278): quoting note about PowerShell's $OFS, a
//     comment, not an expansion in the dispatched string;
//   - the Windows branch below: deliberately PowerShell, base64-encoded (via
//     se-os-commands.mjs's SeWindowsCommands#wrapForMember) so no host shell
//     ever re-parses it;
//   - the POSIX branch below: `$HOME` expanded by the POSIX member's own
//     shell, matching what src/os/linux.ts wrote.
// Everything else dispatched to a member is plain `git`/`bd`/`node -e`
// argv-shaped text (see stageCommandBodyMemberSide ~line 2195 and the
// two-sequential-calls note at ~line 5685, which already document why they
// avoid `&&` and `$`), inert across POSIX, PowerShell and cmd.exe.
//
// `target` is whatever se-os-commands.mjs's getSeCommands() accepts: a bare
// OS string (back-compat -- resolves to the PowerShell implementation for
// 'windows', matching pre-shell-aware behavior) or a { os, shell } record
// (resolveMemberTarget's shape), so a Windows member whose shell is
// Git-for-Windows bash gets the bash-flavored credential-read command instead
// of a PowerShell one. Label validation and byte-identical string shapes are
// now owned by the SePosixCommands/SeWindowsCommands/SeWindowsGitbashCommands
// classes themselves -- see se-os-commands.mjs.
/**
 * @param {{ os?: string, shell?: string }|string} target
 * @param {string} label
 * @param {string} [memberId] - set only for a member-scoped helper (member_detail vcsCredentials[].memberScoped)
 * @returns {{ command: string, descriptor: string }}
 */
export function buildCredentialReadCommand(target, label, memberId) {
    return getSeCommands(target).readCredentialHelper(label, memberId);
}

// Splits a VCSModule create-pull-request curl result's captured stdout into
// its HTTP status code and JSON body. VCSModule's buildCreatePrCommand always
// appends `-w '\n%{http_code}'`, so curl's own stdout is "<json body>\n<status>".
// A builder may also pass curl `-D -` (bitbucket.mjs does), which puts the
// RESPONSE header block(s) first: "HTTP/x NNN\r\nName: v\r\n\r\n<body>\n<status>".
// Each leading block is consumed into `headers` (lowercased names; a later
// block -- after a 100 Continue -- replaces an earlier one), and the rest
// parses exactly as before, so output without headers is unaffected.
// Cookie-bearing and auth headers are dropped, never returned: callers quote
// header values into log lines.
/**
 * @param {string} output
 * @returns {{ status: number|null, body: unknown, bodyText: string, headers: Record<string, string> }}
 */
function parseVcsCurlOutput(output) {
    let text = String(output || '');
    const headers = {};
    while (/^HTTP\/\d(?:\.\d)? \d{3}/.test(text)) {
        const end = /\r?\n\r?\n/.exec(text);
        const block = end ? text.slice(0, end.index) : text;
        text = end ? text.slice(end.index + end[0].length) : '';
        for (const k of Object.keys(headers)) delete headers[k];
        for (const line of block.split(/\r?\n/).slice(1)) {
            const colon = line.indexOf(':');
            if (colon <= 0) continue;
            const name = line.slice(0, colon).trim().toLowerCase();
            if (/^(?:set-cookie|cookie|authorization|proxy-authorization|www-authenticate|proxy-authenticate)$/.test(name)) continue;
            headers[name] = line.slice(colon + 1).trim();
        }
    }
    const lines = text.split('\n');
    const statusLine = lines.length ? lines[lines.length - 1].trim() : '';
    const status = /^\d+$/.test(statusLine) ? parseInt(statusLine, 10) : null;
    const bodyText = (status !== null ? lines.slice(0, -1) : lines).join('\n').trim();
    let body = null;
    if (bodyText) {
        try {
            body = JSON.parse(bodyText);
        } catch {
            body = null;
        }
    }
    return { status, body, bodyText, headers };
}

const PR_AUTH_404_TEXT_RE = /not accessible by (this )?(integration|token|personal access token)|requires (authentication|additional scopes?)|insufficient (scope|permission)/i;

// A PR-creation response is REACTIVE-auth-classified (as opposed to a
// generic failure) when the token that raised it is stale/expired (401),
// lacks the scope/permission GitHub requires (403), or -- because GitHub
// sometimes answers a scope refusal with 404 instead of 403, to avoid
// leaking whether a private repo exists to a token that cannot see it -- a
// 404 whose body text itself names a scope/permission/authentication
// refusal. Anything else (422 already-exists, 5xx, malformed body, a bare
// 404 with no such text) is left exactly as it classified before this bead:
// a plain failure, never retried.
/**
 * @param {number|null} status
 * @param {string} errorText
 * @returns {boolean}
 */
function isPrAuthFailure(status, errorText) {
    if (status === 401 || status === 403) return true;
    if (status === 404 && PR_AUTH_404_TEXT_RE.test(String(errorText || ''))) return true;
    return false;
}

// Mints a just-in-time push+pr credential for `member`, builds the
// create-pull-request command through VCSModule (the orchestrator-side
// command builder, apra-fleet-tfx.7) with a '{{vcs_token_inline}}'
// placeholder where the credential belongs, and dispatches it through the
// SERVER-SIDE handoff `fleetApi.vcsCredentialExec()` (vcs_credential_exec),
// which reads the credential, substitutes it and redacts it without the
// plaintext ever reaching this process -- `member` is still a dumb executor
// of a command this function (and VCSModule) decided, never `gh`, never a
// server-side fallback that picks its own command. Returns the
// same shape both PR-raising call sites need: { ok, alreadyExists, prUrl,
// error, authFailure }, mirroring the interpretation contract the reverted
// server-side create-pull-request.ts tool used (2xx -> success; 422 "already
// exists" -> idempotent success; anything else -> error).
//
// REACTIVE auth self-heal (apra-fleet-647.1.1.1): on an auth-classified
// response (see isPrAuthFailure above), this re-provisions a push+pr
// credential via provisionPrCapableAuthForMember and retries the SAME
// PR-creation command exactly once -- bounded one-shot semantics mirroring
// runGitStep/runDoltStep's onAuthFailure loop. The retry needs no token
// re-read of its own any more: the command still carries the placeholder, so
// the retry's handoff call re-reads the freshly re-provisioned credential
// server-side. If the retry still fails, the failure (auth or not) is
// returned as-is; the raw token is never logged (and is never even held
// here), only `built.logSafeCommand`.
//
// EXISTING-PR UPDATE (optional `updateExisting`). A sprint relaunched on a
// branch that already has a PR must not leave the old run's verdict in the
// title/body. When the caller passes `updateExisting(old) -> { title, body }`
// and creation reports already-exists, this finds the open PR for
// head -> base (provider 'find-pull-request' builder -- the create response
// carries neither the PR id nor its current body), hands the old title/body
// to `updateExisting`, and PATCHes the result ('update-pull-request'
// builder), with the same placeholder handoff, body cap and one-shot auth
// self-heal as creation. It never throws: any failure (including a provider
// with no such builder) comes back as `updated: false` + `updateError` for
// the caller to log as a WARNING, leaving the PR as it was. Without
// `updateExisting` the returned shape is exactly the historical one.
/**
 * `body` may also be a function of the provider's text limits
 * ({ descriptionMaxLength, commentMaxLength }, see vcs-module.mjs
 * getProviderTextLimits), called once the provider is resolved, and
 * `updateExisting(old, limits)` receives the same limits as its second
 * argument; either may answer a string or a { body } object. A pr-body.mjs
 * buildSprintPrBody answer ({ body, comments, failedBody, ... }) also has its
 * overflow (notes continuation and every section that did not fit) posted as
 * engine-marked PR comments once the PR is created or updated (upserted on a
 * relaunch, see ./pr-overflow-comments.mjs), then the description is updated
 * a second time so its pointer line links to those comments
 * (linkedBodyFor); the result then carries `overflow` ({ ok, posted,
 * updated, unchanged, removed, error, urls, linked }). An overflow failure
 * never fails the call: it is logged as a WARNING and the description is
 * rewritten to point at the run log.
 * @param {{ fleetApi: object, command: Function, member: string, base: string, head: string, title: string, body?: string|Function, log?: Function, logPrefix: string, updateExisting?: Function }} opts
 * @returns {Promise<{ ok: boolean, alreadyExists: boolean, prUrl: string|null, error: string|null, authFailure: boolean, updated?: boolean, updateError?: string|null }>}
 */
export async function raiseVcsPrForMember(opts) {
    // Without a provider app the call runs on the member's own credential,
    // which nobody vouched for: a pull request that cannot be opened with it,
    // whatever the cause and whether returned or thrown, is a SKIPPED one
    // (`skipPr`), never the end of a sprint that already has its verdict.
    const used = { existingCredential: false };
    let result;
    try {
        result = await attemptVcsPr({ ...opts, used });
    } catch (err) {
        if (!used.existingCredential) throw err;
        result = { ok: false, alreadyExists: false, prUrl: null, error: (err && err.message) || String(err), authFailure: false };
    }
    if (result.ok || !used.existingCredential) return result;
    return { ...result, error: redactUrlUserinfo(result.error), skipPr: true };
}

/** The body of raiseVcsPrForMember; sets `used.existingCredential`. */
async function attemptVcsPr({ fleetApi, command, member, base, head, title, body, log = () => {}, logPrefix, remoteUrlOverride, updateExisting, used }) {
    let repo;
    // Set when the provider's buildProvisionArgs hook answered `skip` (its
    // credential is deployed out of band only -- see provisionVcsAuthForMember).
    let skippedProvider = null;
    // Set when the skip is "no app configured, using the member's own deployed
    // credential": its permissions are unknown, so a refusal is explained.
    let existingCredential = false;
    try {
        const provisioned = await provisionPrCapableAuthForMember({ fleetApi, command, member, log, logPrefix, remoteUrlOverride });
        repo = provisioned.repo;
        if (provisioned.provisionSkipped && provisioned.provider) skippedProvider = provisioned.provider;
        existingCredential = !!provisioned.existingCredential;
        used.existingCredential = existingCredential;
    } catch (provisionErr) {
        // apra-fleet-5co8.15: provisionPrCapableAuthForMember has no failSoft
        // of its own (by design -- see its doc comment above), so a
        // provisioning failure that happens BEFORE any PR-creation attempt
        // (e.g. a missing Azure DevOps PAT credential-store entry) used to
        // escape here as the raw provision_vcs_auth failure text and abort
        // the whole sprint. Degrade it the same way the reactive
        // auth-self-heal retry below already degrades a mid-retry failure:
        // log the provider's own authRemedy hint (never a wording duplicated
        // here) and return authFailure:true instead of throwing, so a caller
        // (Publish PR, finalizeAbort) can report clean, actionable guidance
        // and keep going rather than aborting on this condition.
        let remedyHint = null;
        // A provider mismatch is not a credential problem: its message already
        // names the fix, and any provider's credential remedy would be unrelated.
        if (provisionErr && provisionErr.code === VCS_PROVIDER_MISMATCH) {
            log(`${logPrefix}: PR-capable credential provisioning failed for member '${member}'; degrading (not throwing): ${provisionErr.message}`);
            return { ok: false, alreadyExists: false, prUrl: null, error: provisionErr.message, authFailure: true };
        }
        try {
            // The TARGET remote's provider wins over the member's registered
            // one (same rule provisionVcsAuthForMember applies at push+pr): a
            // GitHub-registered member publishing to bitbucket.org must be
            // told the Bitbucket remedy, not the registered provider's.
            let remedyProvider = null;
            try {
                let remote = remoteUrlOverride ? String(remoteUrlOverride).trim() : '';
                if (!remote) {
                    const r = await command('git remote get-url origin', { member_name: member, silent: true, failSoft: true });
                    remote = r && r.ok ? String(r.output || '').trim() : '';
                }
                if (remote) remedyProvider = detectVcsProviderFromRemote(remote);
            } catch { /* fall back to the registered provider below */ }
            if (!remedyProvider) ({ provider: remedyProvider } = await resolveProvider(member, { fleetApi }));
            const impl = getVcsProvider(remedyProvider);
            if (impl && impl.authRemedy && impl.authRemedy.hint) remedyHint = impl.authRemedy.hint;
        } catch (resolveErr) {
            log(`${logPrefix}: could not resolve member '${member}'s VCS provider to look up an auth remedy hint (falling back to the raw provisioning error): ${resolveErr.message}`);
        }
        // The provider's remedy text is generic ("PATs cannot be re-minted
        // server-side ..."); on its own it hid WHY provisioning failed --
        // an unreadable remote, a missing credential-store entry and a dead
        // PAT all printed the same paragraph. Keep the hint, but lead with
        // the actual cause so the operator fixes the right thing.
        const message = remedyHint
            ? `Could not provision a push+pr credential for member '${member}': ${provisionErr.message} -- ${remedyHint}`
            : provisionErr.message;
        log(`${logPrefix}: PR-capable credential provisioning failed for member '${member}'; degrading (not throwing): ${message}`);
        return { ok: false, alreadyExists: false, prUrl: null, error: message, authFailure: true };
    }
    if (!repo) {
        const remoteSource = remoteUrlOverride ? 'the supplied remote URL' : `member '${member}' git remote`;
        throw new Error(`Could not derive an owner/repo from ${remoteSource} -- cannot build a VCSModule create-pull-request command without one.`);
    }
    // apra-fleet-lzfv.5: resolve the member's OWN registered VCS provider
    // (VCSModule.resolveProvider(), never a hardcoded 'github' literal --
    // same rule provisionVcsAuthForMember already follows) so
    // buildCreatePrCommand dispatches to the right REST dialect for a
    // dev.azure.com (or any other) remote, not just GitHub.
    //
    // Resolved BEFORE the handoff below because the credential is keyed
    // by provider too: provision_vcs_auth deploys the credential helper
    // under `label = input.label ?? input.provider`
    // (src/tools/provision-vcs-auth.ts), and neither the shared
    // GitHub-App-shaped arguments nor a provider's buildProvisionArgs hook
    // sends an explicit label -- so the credential the handoff must read is
    // the one under $HOME/.fleet-git-credential-<provider>. Passing the
    // 'github' label unconditionally (the pre-fix default this path once
    // carried, back when it read the token itself) made every Azure DevOps
    // member's PR raise fail with "Failed to read VCS credential token ...
    // from '$HOME/.fleet-git-credential-github'" (or, worse, silently reuse a
    // stale GitHub token left over from an earlier provider and send it to
    // dev.azure.com). `credentialLabel` is threaded into every
    // vcsCredentialExec() call below for exactly that reason.
    //
    // A skipped provision never persisted a vcsProvider, so a member that had
    // none registered (provider detected from its remote) would make
    // resolveProvider() throw here -- use the provider the skip named instead.
    //
    // The credential itself is chosen by the URL the PR targets: the server
    // resolves it to the member credential git uses for that URL (most
    // specific matching scope), so a member holding several credentials for
    // one provider (two orgs on one host, an old provider-named credential
    // next to an org-scoped one) publishes with the one its pushes use. The
    // REST dialect follows that URL's provider too; the member's registered
    // provider is only the default when the URL names none (e.g. a
    // self-hosted host). `credentialLabel` remains the label-only fallback
    // when no URL is known.
    let targetUrl = remoteUrlOverride ? String(remoteUrlOverride).trim() : '';
    if (!targetUrl) {
        try {
            const r = await command('git remote get-url origin', { member_name: member, silent: true, failSoft: true });
            targetUrl = r && r.ok ? String(r.output || '').trim() : '';
        } catch { /* no URL: the label fallback below */ }
    }
    const urlProvider = targetUrl ? detectVcsProviderFromRemote(targetUrl) : null;
    const { provider } = urlProvider ? { provider: urlProvider } : skippedProvider ? { provider: skippedProvider } : await resolveProvider(member, { fleetApi });
    const credentialLabel = vcsCredentialLabelForProvider(provider);
    // The provider's own text limits (its descriptor's descriptionMaxLength /
    // commentMaxLength). A caller that passes `body` (or answers
    // `updateExisting`) as a function of these gets a description built to
    // THIS provider's limit rather than one global cap; a function answer may
    // be a string or a pr-body.mjs buildSprintPrBody result ({ body, ... }).
    const textLimits = getProviderTextLimits(provider);
    const bodyText = (v) => (v && typeof v === 'object' && typeof v.body === 'string' ? v.body : v);
    // A { body, comments, failedBody, ... } answer (pr-body.mjs
    // buildSprintPrBody) also carries the reviewer-notes overflow, posted as
    // PR comments once the PR exists (publishOverflow below).
    const bodyParts = (v) => (v && typeof v === 'object' && Array.isArray(v.comments) ? v : null);
    let createParts = null;
    if (typeof body === 'function') {
        const composed = body(textLimits);
        createParts = bodyParts(composed);
        body = bodyText(composed);
    }
    // The provider's operator-facing remedy, appended to every degraded
    // (authFailure) outcome below when the credential is out-of-band only.
    const skippedRemedy = () => {
        const impl = getVcsProvider(provider);
        if (existingCredential && impl && impl.existingCredentialRemedy) return ` -- ${impl.existingCredentialRemedy.setup}`;
        return impl && impl.authRemedy && impl.authRemedy.hint ? ` -- ${impl.authRemedy.hint}` : '';
    };
    // A token that may not see the repository is answered with a bare 404.
    const isRefusal = (status, text) => isPrAuthFailure(status, text) || (existingCredential && status === 404);
    // Provider-owned explanation of an HTTP failure (e.g. Bitbucket 410/403),
    // appended to failure messages. The hook gets the whole parsed response
    // ({ status, body, headers }) plus what this caller knows (credential
    // store names, member, repo coordinates), so it can name the credential
    // type and scopes the server reported instead of guessing from the
    // status. It answers a string (legacy: diagnosis only) or
    // { hint, remedy }; a non-empty `remedy` REPLACES the provider's generic
    // authRemedy.hint for this failure (see vcs-providers/index.mjs).
    // Returns { hint: ' -- ...'|'', remedy: ' -- ...'|null }.
    let storeNames;
    const statusHint = async (parsed) => {
        const impl = getVcsProvider(provider);
        if (existingCredential && impl && impl.existingCredentialRemedy) {
            // The answer's own explanation stands alone: the generic remedy
            // (deploy a token) is only for a failure it says nothing about.
            const why = impl.existingCredentialRemedy.explain({ status: parsed.status, headers: parsed.headers || {}, body: parsed.body });
            return why ? { hint: ` -- ${why.text}`, remedy: '', rateLimited: why.rateLimited === true } : { hint: '', remedy: null };
        }
        if (!impl || typeof impl.httpFailureHint !== 'function') return { hint: '', remedy: null };
        const { status } = parsed;
        if (storeNames === undefined && typeof status === 'number' && status >= 400 && status < 500) {
            storeNames = await listCredentialStoreNames(fleetApi);
        }
        const out = impl.httpFailureHint({
            status,
            body: parsed.body,
            headers: parsed.headers || {},
            ...(storeNames === undefined ? { availableSecrets: null } : storeNames),
            memberName: member,
            repoRef,
            repo,
        });
        if (typeof out === 'string') return { hint: out ? ` -- ${out}` : '', remedy: null };
        const hint = out && typeof out.hint === 'string' && out.hint ? ` -- ${out.hint}` : '';
        const remedy = out && typeof out.remedy === 'string' && out.remedy ? ` -- ${out.remedy}` : null;
        return { hint, remedy };
    };

    // apra-fleet-3swo.7.6: the orchestrator never learns the token at all now.
    // It passes the INLINE placeholder as the `token` parameter, so each
    // provider's builder emits its existing shQuote()'d shape with the
    // placeholder sitting inside its OWN quotes (github.mjs still emits
    // -H 'Authorization: Bearer {{vcs_token_inline}}', azure-devops.mjs still
    // emits -u ':{{vcs_token_inline}}' -- the authentication MECHANISM is
    // unchanged, only the substituted word), and the SERVER substitutes it
    // during the vcs_credential_exec dispatch below, escaped for the interior
    // of those quotes with no quotes of its own (VCS_TOKEN_INLINE_PLACEHOLDER,
    // src/tools/vcs-credential-exec.ts). Deliberately inlined here rather than
    // hoisted to a module constant: the facade suite enumerates this module's
    // top-level declarations symbol-for-symbol and a new const desyncs that
    // census.
    const token = '{{vcs_token_inline}}';
    // Bitbucket REST authenticates with a Bearer token (the same inline
    // token placeholder as above); no username is sent for any provider.
    // Both os AND shell feed the command builder: os picks the curl binary
    // token (curl.exe vs curl), shell picks the quoting dialect. A Windows
    // member whose registered shell is gitbash needs POSIX quoting, not
    // PowerShell doubled-quote escaping -- resolving only the OS here fed
    // shell-less params to shQuote and corrupted the curl -d JSON payload
    // (observed live: GitHub 400 "Problems parsing JSON" on the create-PR
    // endpoint for a windows+gitbash member).
    const { os, shell } = await resolveMemberTarget({ fleetApi, member, log });

    // Request bodies (PR description, title) travel as a member-side file
    // (curl --data-binary @<path>), never inline on the command line -- see
    // vcs-payload.mjs. The absolute directory is resolved here, in JS, from
    // the member registry; a member whose work folder cannot be resolved
    // cannot publish, and says so loudly instead of falling back to inline.
    const payloadDirRes = await resolveVcsPayloadDir({ fleetApi, member, memberOs: os });
    if (payloadDirRes.error) {
        const message = `Cannot raise a PR for member '${member}': ${payloadDirRes.error}`;
        log(`${logPrefix}: ${message}`);
        return { ok: false, alreadyExists: false, prUrl: null, error: message, authFailure: false };
    }
    const payloadPath = () => memberPayloadPath(payloadDirRes.dir).path;
    // Every call logs, once, which credential the server used (label, scope,
    // member-scoped, expiry -- never the token); the last result's
    // description is quoted in failure messages.
    let lastHandoff = null;
    let credentialLogged = false;
    const execVcs = async (b) => {
        const send = (built) => execVcsWithPayload({ fleetApi, command, member, label: credentialLabel, url: targetUrl || undefined, built, target: { os, shell }, log, logPrefix });
        // The member's own credential: ask curl for the response headers too
        // (parseVcsCurlOutput reads them), they tell the causes of a refusal
        // apart; and a call that throws is a failed call, so one made after
        // the pull request was opened never hides that it was.
        const res = !existingCredential ? await send(b) : await send({ ...b, command: `${b.command} -D -` }).catch((err) => ({
            content: [], structuredContent: { ok: false, reason: 'dispatch_failed', exitCode: null, stdout: '', stderr: (err && err.message) || String(err) },
        }));
        const h = (res && res.structuredContent) || null;
        if (h) lastHandoff = h;
        if (h && h.ok && !credentialLogged) {
            credentialLogged = true;
            log(`${logPrefix}: member '${member}' uses VCS credential ${describeCredentialUse(h, credentialLabel)}${targetUrl ? ` for ${credentialUrlForLog(h, targetUrl)}` : ''}.`);
        }
        return res;
    };
    const credentialDesc = () => describeCredentialUse(lastHandoff, credentialLabel);

    // The provider's own coordinate shape (e.g. Azure DevOps' org/project/repo
    // -- see VCSModule.parseProviderRepoRef()/that provider's parseRepoRef
    // hook) when one exists; null for a provider with no such hook (GitHub),
    // which keeps using the two-part `repo` string above unchanged. Only ONE
    // of `repo`/`repoRef` is ever sent below: passing both would let the
    // (possibly provider-specific, e.g. 3-part) canonical `repo` string
    // silently override repoRef's own coordinates and mis-encode the request
    // URL (see azure-devops.mjs's assertRepoCoords doc comment). Both real
    // call sites (Publish PR, [ABORTED] PR) already resolve and pass
    // `remoteUrlOverride` themselves (see their own comments), so this never
    // needs a git-remote read of its own; a caller that omits it simply gets
    // no repoRef (falls back to `repo`, unchanged from before this task).
    const providerRef = remoteUrlOverride ? parseProviderRepoRef(remoteUrlOverride) : null;
    if (providerRef && providerRef.error) {
        throw new Error(providerRef.error);
    }
    const repoRef = providerRef ? providerRef.ref : null;

    // One REST round trip for the existing-PR update path (see the header
    // note): placeholder handoff, 2xx check, one-shot auth self-heal. Returns
    // { ok, built, body } or { ok: false, error } -- never throws on an HTTP
    // or handoff failure.
    const runUpdatePathCall = async (buildFn, what) => {
        let healed = false;
        // eslint-disable-next-line no-constant-condition
        while (true) {
            const b = buildFn();
            const res = await execVcs(b);
            const h = (res && res.structuredContent) || {};
            if (!h.ok || (typeof h.exitCode === 'number' && h.exitCode !== 0)) {
                return { ok: false, error: `${what} dispatch failed (${h.reason || 'nonzero exit'}): ${h.stderr || resultText(res) || '(no detail)'}` };
            }
            const parsed = parseVcsCurlOutput(h.stdout);
            const [lo, hi] = b.interpret.successStatusRange;
            if (parsed.status !== null && parsed.status >= lo && parsed.status <= hi) {
                // Provider-neutral rule (vcs-providers/index.mjs): a 2xx whose
                // body is an HTML/sign-in page, or non-JSON text, is not a
                // result -- a find must not read it as "no open PRs", an
                // update must not read it as done. An EMPTY body (204) is fine.
                const bodyRaw = String(parsed.bodyText || '').trim();
                if (bodyRaw && (parsed.body === null || classifyPrResponseBody(bodyRaw).html)) {
                    const bad = unmappedPrResponseFailure({ status: parsed.status, bodyText: bodyRaw, what, redactUrl: redactUrlUserinfo });
                    log(`${logPrefix}: ${bad.message}`);
                    return { ok: false, error: bad.message, authFailure: bad.authFailure, reason: bad.reason };
                }
                return { ok: true, built: b, body: parsed.body };
            }
            // Bitbucket nests its error text at error.message.
            const msg = (parsed.body && typeof parsed.body.message === 'string') ? parsed.body.message
                : (parsed.body && parsed.body.error && typeof parsed.body.error.message === 'string') ? parsed.body.error.message
                    : (parsed.bodyText || '');
            if (isPrAuthFailure(parsed.status, msg) && !healed && !skippedProvider) {
                healed = true;
                log(`${logPrefix}: ${what} returned an auth-classified failure (HTTP ${parsed.status ?? '(unknown)'}) for member '${member}'; re-provisioning a push+pr credential and retrying once (command: ${b.logSafeCommand}): ${msg}`);
                try {
                    const reprov = await provisionPrCapableAuthForMember({ fleetApi, command, member, log, logPrefix, remoteUrlOverride });
                    if (reprov.repo) repo = reprov.repo;
                } catch (healErr) {
                    return { ok: false, error: `${what} auth self-heal failed: ${healErr.message}` };
                }
                continue;
            }
            const why = await statusHint(parsed);
            return { ok: false, error: `${what} failed: HTTP ${parsed.status ?? '(unknown)'}: ${msg}${why.hint}${skippedProvider && isPrAuthFailure(parsed.status, msg) ? (why.remedy ?? skippedRemedy()) : ''}` };
        }
    };
    const coords = () => ({ provider, ...(repoRef ? { repoRef } : { repo }), token, os, shell });
    // Open PRs for head -> base: { ok: true, prs } or { ok: false, error }.
    // Never throws (a missing builder comes back as { ok: false }).
    const findOpenPrs = async () => {
        try {
            const found = await runUpdatePathCall(() => buildFindPrCommand({ ...coords(), base, head }), 'find-pull-request');
            if (!found.ok) return found;
            return { ok: true, prs: found.built.mapResponse(found.body) };
        } catch (err) {
            return { ok: false, error: (err && err.message) ? err.message : String(err) };
        }
    };
    // Posts (or, on a relaunch, upserts) the reviewer-notes overflow as
    // engine-marked PR comments (./pr-overflow-comments.mjs). Never throws and
    // never fails the publish: a failure is logged as a WARNING naming the PR
    // and chunk, and the description is rewritten to point at the run log
    // (parts.failedBody). Returns null when the body carries no overflow
    // contract (a plain string body) or there is nothing to do.
    const publishOverflow = async ({ prId, prUrl, parts, existing, prTitle }) => {
        if (!parts) return null;
        const comments = parts.comments || [];
        if (!comments.length && !(existing && parts.previousHadOverflow)) return null;
        const label = prUrl || `#${prId}`;
        if (prId === null || prId === undefined || prId === '') {
            log(`${logPrefix}: WARNING: the PR id is unknown, so the ${comments.length} reviewer-notes overflow comment(s) could not be posted -- the full notes are in this run log.`);
            return { ok: false, posted: 0, error: 'PR id unknown' };
        }
        let res;
        try {
            res = await publishPrOverflowComments({
                comments, prId, prLabel: label, prUrl: prUrl || null, existing, run: runUpdatePathCall, coords, payloadPath, log, logPrefix,
            });
        } catch (err) {
            const error = (err && err.message) ? err.message : String(err);
            log(`${logPrefix}: WARNING: posting the reviewer-notes overflow comments on PR ${label} failed: ${error} -- the full notes are in this run log.`);
            res = { ok: false, posted: 0, error };
        }
        if (res.ok) {
            if (comments.length) log(`${logPrefix}: reviewer-notes overflow on PR ${label}: ${comments.length} comment(s) (${res.posted || 0} posted, ${res.updated || 0} updated, ${res.unchanged || 0} unchanged)${res.removed ? `, ${res.removed} earlier comment(s) removed` : ''}.`);
            else if (res.removed) log(`${logPrefix}: removed ${res.removed} earlier reviewer-notes overflow comment(s) from PR ${label} (this run's notes fit the description).`);
            // Second description update: now that the comments' links are
            // known, the pointer line links to them. A failure only leaves
            // the plain "continues in N PR comment(s) below" pointer.
            const linkedBody = comments.length && typeof parts.linkedBodyFor === 'function' ? parts.linkedBodyFor(res.urls || []) : null;
            if (linkedBody) {
                const linked = await runUpdatePathCall(() => buildUpdatePrCommand({
                    ...coords(), pull_request_id: prId, payload_path: payloadPath(), title: prTitle, body: linkedBody,
                }), 'update-pull-request');
                if (!linked.ok) log(`${logPrefix}: WARNING: could not add the overflow comment links to the description of PR ${label}: ${linked.error} -- it still says the text continues in the PR comments.`);
                return { ...res, linked: linked.ok };
            }
            if (comments.length && !parts.descriptionUnchanged) log(`${logPrefix}: WARNING: the provider gave no link for the overflow comment(s) on PR ${label}; the description says they are below without linking them.`);
            return { ...res, linked: false };
        }
        // A partial failure (some comments did reach the PR) names how many.
        const onPr = (res.posted || 0) + (res.updated || 0) + (res.unchanged || 0);
        const failedBody = typeof parts.failedBodyFor === 'function' ? parts.failedBodyFor(onPr) : parts.failedBody;
        if (failedBody) {
            const fix = await runUpdatePathCall(() => buildUpdatePrCommand({
                ...coords(), pull_request_id: prId, payload_path: payloadPath(), title: prTitle, body: failedBody,
            }), 'update-pull-request');
            if (!fix.ok) log(`${logPrefix}: WARNING: could not rewrite the description of PR ${label} to say the overflow comments were not posted: ${fix.error}`);
        }
        return res;
    };
    // `knownPr` skips the lookup when the caller already found the PR.
    const updateExistingPr = async (knownPr = null) => {
        try {
            let pr = knownPr;
            if (!pr) {
                const found = await findOpenPrs();
                if (!found.ok) return { updated: false, updateError: found.error, prUrl: null };
                if (!found.prs.length) {
                    return { updated: false, updateError: `no open pull request found for '${head}' -> '${base}'`, prUrl: null };
                }
                pr = found.prs[0];
            }
            // A provider whose list response truncates the description
            // (Azure DevOps: 400 chars) declares get-pull-request: read the
            // full PR by id so the rebuild sees the whole earlier body (run
            // history, overflow pointer). When that read fails, never rebuild
            // from the truncated copy -- leave the PR as it is.
            if (providerImplementsAction(provider, 'get-pull-request')) {
                let got;
                try {
                    got = await runUpdatePathCall(() => buildGetPrCommand({ ...coords(), pull_request_id: pr.id }), 'get-pull-request');
                } catch (err) {
                    got = { ok: false, error: (err && err.message) ? err.message : String(err) };
                }
                const full = got.ok ? got.built.mapResponse(got.body) : null;
                if (!full || full.id === null || full.id === undefined || typeof full.body !== 'string') {
                    const why = got.ok ? 'the response is not a pull request' : got.error;
                    log(`${logPrefix}: WARNING: could not read the full description of existing PR ${pr.url || `#${pr.id}`} (${why}); its body was NOT rewritten, so the PR is left as it was.`);
                    return { updated: false, updateError: `could not read the full existing PR: ${why}`, prUrl: pr.url };
                }
                pr = { ...pr, title: full.title || pr.title, body: full.body };
            }
            const next = { ...(updateExisting({ title: pr.title, body: pr.body }, textLimits) || {}) };
            // The title is changed only when updateExisting returns one (it
            // keeps a human-written title); otherwise the PR's own title is
            // sent back unchanged, since every update builder sends a title.
            const nextTitle = next.title || pr.title || title;
            const nextParts = bodyParts(next.body);
            if (next.body !== undefined) next.body = bodyText(next.body);
            // The text outside the fleet block leaves no room for it
            // (pr-body.mjs buildSprintPrBody descriptionUnchanged): the
            // description is never sent, so the provider limit can never cut
            // it; only a changed title is, with the description as it is,
            // and only when that description is within the limit.
            if (nextParts && nextParts.descriptionUnchanged) {
                const label = pr.url || `#${pr.id}`;
                log(`${logPrefix}: WARNING: the description of PR ${label} leaves no room for the fleet block within the ${textLimits.descriptionMaxLength ?? PR_DESCRIPTION_MAX_LENGTH}-character limit; it is left unchanged and the sprint text goes to PR comments only.`);
                const oldBody = typeof pr.body === 'string' ? pr.body : '';
                if (nextTitle !== pr.title && oldBody.length <= (textLimits.descriptionMaxLength ?? PR_DESCRIPTION_MAX_LENGTH)) {
                    const retitled = await runUpdatePathCall(() => buildUpdatePrCommand({
                        ...coords(), pull_request_id: pr.id, payload_path: payloadPath(), title: nextTitle, body: oldBody,
                    }), 'update-pull-request');
                    if (!retitled.ok) return { updated: false, updateError: retitled.error, prUrl: pr.url };
                }
                const overflow = await publishOverflow({ prId: pr.id, prUrl: pr.url, parts: nextParts, existing: true, prTitle: nextTitle });
                return { updated: true, updateError: null, prUrl: pr.url, descriptionUnchanged: true, ...(overflow ? { overflow } : {}) };
            }
            let warned = false;
            const upd = await runUpdatePathCall(() => {
                const b = buildUpdatePrCommand({
                    ...coords(),
                    pull_request_id: pr.id,
                    payload_path: payloadPath(),
                    title: nextTitle,
                    body: next.body !== undefined ? next.body : body,
                });
                if (b.descriptionTruncated && !warned) {
                    warned = true;
                    log(`${logPrefix}: WARNING: updated PR description for member '${member}' was ${b.descriptionTruncated.originalLength} chars, exceeding the ${b.descriptionTruncated.maxLength}-char limit; truncated.`);
                }
                return b;
            }, 'update-pull-request');
            if (!upd.ok) return { updated: false, updateError: upd.error, prUrl: pr.url };
            const overflow = await publishOverflow({ prId: pr.id, prUrl: pr.url, parts: nextParts, existing: true, prTitle: nextTitle });
            return { updated: true, updateError: null, prUrl: pr.url, ...(overflow ? { overflow } : {}) };
        } catch (err) {
            return { updated: false, updateError: (err && err.message) ? err.message : String(err), prUrl: null };
        }
    };

    // Providers whose create is not an upsert (and whose duplicate-PR
    // response is unverified) declare `findBeforeCreate`: look up the open PR
    // for head -> base FIRST and update it in place (preserving the run
    // history block) instead of POSTing a second PR. A failed lookup falls
    // through to the normal create path.
    if (typeof updateExisting === 'function') {
        const preImpl = getVcsProvider(provider);
        if (preImpl && preImpl.findBeforeCreate === true) {
            const pre = await findOpenPrs();
            if (pre.ok && pre.prs.length) {
                const pr = pre.prs[0];
                const upd = await updateExistingPr(pr);
                const updUrl = upd.prUrl || pr.url;
                if (updUrl) log(`${logPrefix}: updated PR URL for member '${member}': ${updUrl}`);
                return { ok: true, alreadyExists: true, prUrl: updUrl, error: null, authFailure: false, updated: upd.updated, updateError: upd.updateError, ...(upd.overflow ? { overflow: upd.overflow } : {}) };
            }
            if (!pre.ok) {
                log(`${logPrefix}: could not check for an existing open PR before creating (${pre.error}); creating a new one.`);
            }
        }
    }

    let authHealAttempted = false;
    // apra-fleet PR-body length fix: buildCreatePrCommand deterministically
    // truncates `body` to PR_DESCRIPTION_MAX_LENGTH and reports it back via
    // `descriptionTruncated` (see vcs-module.mjs -- that module stays pure/
    // I/O-free, so the warning is logged here). Guarded so a retry of the
    // SAME (already-truncated) body after an auth self-heal never re-logs it.
    let truncationWarned = false;
    // eslint-disable-next-line no-constant-condition
    while (true) {
        const built = buildCreatePrCommand({
            provider,
            ...(repoRef ? { repoRef } : { repo }),
            base, head, title, body, token, os, shell,
            payload_path: payloadPath(),
        });

        if (built.descriptionTruncated && !truncationWarned) {
            truncationWarned = true;
            const { originalLength, maxLength } = built.descriptionTruncated;
            log(`${logPrefix}: WARNING: PR description for member '${member}' was ${originalLength} chars, exceeding the ${maxLength}-char limit; truncated to the first ${maxLength} chars before raising the PR.`);
        }

        // The server-side credential handoff, NOT command(): the placeholder
        // built into `built.command` above is substituted INSIDE the server,
        // the substituted command is dispatched from there, and the credential
        // is redacted out of the stdout/stderr this process reads back. No
        // plaintext token ever transits the orchestrator, so there is nothing
        // here for a captured result, a log line or a written file to leak.
        if (!fleetApi || typeof fleetApi.vcsCredentialExec !== 'function') {
            throw new Error(
                `Cannot raise a PR for member '${member}': this fleet client exposes no vcs_credential_exec tool, `
                + 'and the orchestrator no longer reads VCS credential tokens itself. Upgrade the fleet server/client '
                + 'to a version that provides the vcs_credential_exec tool.',
            );
        }
        const execRes = await execVcs(built);
        const handoff = (execRes && execRes.structuredContent) || {};
        const handoffText = resultText(execRes);
        // A credential-side failure HARD-FAILS, exactly as reading the token
        // ourselves used to throw -- never an advisory warning that lets the
        // sprint carry on with no credential. 'dispatch_failed' is the one
        // non-ok reason that is a COMMAND failure rather than a credential
        // failure, so it degrades the same way a failed command() dispatch
        // did: returned, not thrown.
        if (handoff.reason === 'no_matching_credential') {
            // The member holds no credential whose scope covers the PR's
            // repository URL: nothing could be read, so no PR is possible.
            // The server's text names the credentials it considered and the
            // provision_vcs_auth call that adds a matching one.
            const message = `No VCS credential of member '${member}' applies to ${credentialUrlForLog(handoff, targetUrl)}: ${handoffText || '(no detail)'}`;
            log(`${logPrefix}: ${message}`);
            return { ok: false, alreadyExists: false, prUrl: null, error: message, authFailure: true };
        }
        if (!handoff.ok && handoff.reason !== 'dispatch_failed') {
            // Out-of-band-only credential (provision skipped) that is absent:
            // the operator has not deployed it yet. Degrade to a skipped PR
            // naming the fix instead of failing the sprint. A just-in-time
            // minted credential that cannot be read is still a hard failure.
            // credential_read_failed WITHOUT an exitCode means the read itself
            // threw (dispatch/connection error): the credential may well be
            // deployed, so report the read failure and never take the
            // credentialAbsent path that closes targets without a PR.
            const transientRead = handoff.reason === 'credential_read_failed' && typeof handoff.exitCode !== 'number';
            if (skippedProvider && transientRead) {
                const message = `Could not read the VCS credential ${credentialDesc()} on member '${member}' `
                    + `(transient read failure, vcs_credential_exec reason: ${handoff.reason}): ${handoffText || '(no detail)'}`;
                log(`${logPrefix}: ${message}`);
                return { ok: false, alreadyExists: false, prUrl: null, error: message, authFailure: false, credentialReadFailed: true };
            }
            if (skippedProvider && ['credential_read_failed', 'credential_empty', 'username_empty'].includes(handoff.reason)) {
                const message = `No usable VCS credential ${credentialDesc()} is deployed on member '${member}' `
                    + `(vcs_credential_exec reason: ${handoff.reason})${credentialFixSuffix(handoff)}${skippedRemedy()}`;
                log(`${logPrefix}: ${message}`);
                // credentialAbsent: no PR was possible at all (nothing is
                // deployed), as opposed to a deployed credential that failed.
                // Publish PR keeps the pre-PR-support behaviour for it.
                return { ok: false, alreadyExists: false, prUrl: null, error: message, authFailure: true, ...(existingCredential ? {} : { credentialAbsent: true }) };
            }
            throw new Error(
                `Failed to read VCS credential token for member '${member}' from the `
                + `credential helper ${credentialDesc()} via vcs_credential_exec `
                + `(reason: ${handoff.reason || '(none)'}): ${handoffText || '(no detail)'}`,
            );
        }
        if (!handoff.ok || (typeof handoff.exitCode === 'number' && handoff.exitCode !== 0)) {
            const failText = handoff.stderr || handoffText || 'vcs_credential_exec failed';
            return { ok: false, alreadyExists: false, prUrl: null, error: failText, authFailure: false };
        }

        const parsedResponse = parseVcsCurlOutput(handoff.stdout);
        const { status, body: respBody, bodyText } = parsedResponse;
        const [lo, hi] = built.interpret.successStatusRange;
        if (status !== null && status >= lo && status <= hi) {
            // apra-fleet-lzfv.5: read the created PR's id/url through the
            // provider's OWN pullRequestResponse.map hook (declared on its
            // descriptor -- see vcs-providers/github.mjs and
            // vcs-providers/azure-devops.mjs) instead of a GitHub-dialect
            // `html_url` field literal here. A provider with no mapping
            // (should not happen for an auth-backend provider, but never
            // throws) yields prUrl: null rather than crashing on an
            // otherwise-successful PR.
            const impl = getVcsProvider(provider);
            const mapped = (impl && impl.pullRequestResponse && typeof impl.pullRequestResponse.map === 'function')
                ? impl.pullRequestResponse.map(respBody, repoRef ? { repoRef } : { repo })
                : { id: null, url: null };
            // Provider-neutral rule (vcs-providers/index.mjs): a 2xx that
            // maps to no PR id/URL did not create a PR -- e.g. an HTTP 203
            // HTML sign-in page for an unauthenticated request. A sign-in
            // page is an auth failure; anything else is a typed
            // unexpected-response failure. Never ok:true with prUrl null.
            const hasId = mapped && mapped.id !== null && mapped.id !== undefined && mapped.id !== '';
            if (!hasId || !mapped.url) {
                const bad = unmappedPrResponseFailure({ status, bodyText, what: 'create-pull-request', redactUrl: redactUrlUserinfo });
                log(`${logPrefix}: PR creation for member '${member}' did not open a PR: ${bad.message}`);
                return { ok: false, alreadyExists: false, prUrl: null, error: bad.message, authFailure: bad.authFailure, reason: bad.reason };
            }
            log(`${logPrefix}: opened PR URL for member '${member}': ${mapped.url}`);
            const overflow = await publishOverflow({ prId: mapped.id, prUrl: mapped.url, parts: createParts, existing: false, prTitle: title });
            return { ok: true, alreadyExists: false, prUrl: mapped.url, error: null, authFailure: false, ...(overflow ? { overflow } : {}) };
        }

        const errorMessages = [];
        if (respBody && typeof respBody.message === 'string') errorMessages.push(respBody.message);
        if (respBody && respBody.error && typeof respBody.error.message === 'string') errorMessages.push(respBody.error.message);
        if (respBody && Array.isArray(respBody.errors)) {
            for (const e of respBody.errors) {
                if (e && typeof e.message === 'string') errorMessages.push(e.message);
            }
        }
        const errorText = errorMessages.join('; ') || bodyText || `HTTP ${status ?? '(unknown)'}`;

        if (built.interpret.alreadyExistsStatus != null && built.interpret.alreadyExistsPattern && status === built.interpret.alreadyExistsStatus && new RegExp(built.interpret.alreadyExistsPattern, 'i').test(errorText)) {
            const urlMatch = /https?:\/\/\S+/.exec(errorText);
            const existingUrl = urlMatch ? urlMatch[0].replace(/[.,)]+$/, '') : null;
            const existing = { ok: true, alreadyExists: true, prUrl: existingUrl, error: null, authFailure: false };
            if (typeof updateExisting !== 'function') return existing;
            const upd = await updateExistingPr();
            return { ...existing, prUrl: upd.prUrl || existingUrl, updated: upd.updated, updateError: upd.updateError, ...(upd.overflow ? { overflow: upd.overflow } : {}) };
        }

        const authFailed = isRefusal(status, errorText);
        if (authFailed && skippedProvider) {
            // Nothing to re-provision (the provider skipped it), so a retry
            // would resend the same credential: report it with the remedy.
            const why = await statusHint(parsedResponse);
            return { ok: false, alreadyExists: false, prUrl: null, error: `HTTP ${status ?? '(unknown)'}: ${errorText}${why.hint} [credential used: ${credentialDesc()}]${existingCredential && why.hint ? '' : credentialFixSuffix(lastHandoff)}${why.remedy ?? skippedRemedy()}`, authFailure: !why.rateLimited };
        }

        // A provider whose duplicate-PR response is unverified declares
        // `probeExistingOnFailure` instead of an alreadyExists dialect: on any
        // other non-2xx create failure, look for an open PR for head -> base,
        // and treat a hit as already-exists (then update it like above).
        if (!authFailed && built.interpret.probeExistingOnFailure) {
            const found = await findOpenPrs();
            if (found.ok && found.prs.length) {
                const pr = found.prs[0];
                log(`${logPrefix}: PR creation for '${head}' -> '${base}' failed (HTTP ${status ?? '(unknown)'}: ${errorText}) but an open PR already exists for it${pr.url ? `: ${pr.url}` : ''} -- treating as already-exists.`);
                const existing = { ok: true, alreadyExists: true, prUrl: pr.url, error: null, authFailure: false };
                if (typeof updateExisting !== 'function') return existing;
                const upd = await updateExistingPr(pr);
                return { ...existing, prUrl: upd.prUrl || pr.url, updated: upd.updated, updateError: upd.updateError, ...(upd.overflow ? { overflow: upd.overflow } : {}) };
            }
            if (!found.ok) {
                log(`${logPrefix}: could not check for an existing open PR after the create failure (${found.error}); reporting the create failure.`);
            }
        }

        // The self-heal re-provisions the provider-named label. When the PR's
        // URL resolves to a DIFFERENT label (a more specific scope the member
        // also holds), re-provisioning cannot change the credential used, so
        // say so with the fix for the credential that was used instead of
        // retrying with the same one.
        const resolvedOther = !!lastHandoff && lastHandoff.credentialResolvedBy === 'url'
            && typeof lastHandoff.credentialLabel === 'string' && lastHandoff.credentialLabel !== credentialLabel;
        if (authFailed && !authHealAttempted && resolvedOther) {
            const why = await statusHint(parsedResponse);
            const message = `HTTP ${status ?? '(unknown)'}: ${errorText}${why.hint} [credential used: ${credentialDesc()}]`
                + ` -- the repository URL resolves to that credential, not to the '${credentialLabel}' credential the sprint provisions, so re-provisioning '${credentialLabel}' would not change it; renew the credential used.${credentialFixSuffix(lastHandoff)}`;
            log(`${logPrefix}: PR creation for member '${member}' was refused and no self-heal applies: ${message}`);
            return { ok: false, alreadyExists: false, prUrl: null, error: message, authFailure: true };
        }
        if (authFailed && !authHealAttempted) {
            authHealAttempted = true;
            log(`${logPrefix}: PR creation returned an auth-classified failure (HTTP ${status ?? '(unknown)'}) for member '${member}'; re-provisioning a push+pr credential and retrying once (command: ${built.logSafeCommand}): ${errorText}`);
            try {
                const reprov = await provisionPrCapableAuthForMember({ fleetApi, command, member, log, logPrefix, remoteUrlOverride });
                if (reprov.repo) repo = reprov.repo;
                if (reprov.provisionSkipped) {
                    // The provider deploys its credential out of band, so the
                    // re-provision ran nothing: no heal happened and a retry
                    // would resend a byte-identical command.
                    log(`${logPrefix}: no PR auth self-heal ran for member '${member}' (provider '${reprov.provider || provider}' skipped re-provisioning); not retrying.`);
                    const why = await statusHint(parsedResponse);
                    return { ok: false, alreadyExists: false, prUrl: null, error: `HTTP ${status ?? '(unknown)'}: ${errorText}${why.hint} [credential used: ${credentialDesc()}]${credentialFixSuffix(lastHandoff)}${why.remedy ?? skippedRemedy()}`, authFailure: true };
                }
                // No token re-read here any more: `built.command` still
                // carries the placeholder, so the retry's own
                // vcs_credential_exec dispatch re-reads the FRESHLY
                // re-provisioned credential server-side, once per call. The
                // bounded one-shot retry semantics are unchanged.
            } catch (healErr) {
                log(`${logPrefix}: PR auth self-heal failed for member '${member}'; not retrying further: ${healErr.message}`);
                return { ok: false, alreadyExists: false, prUrl: null, error: `HTTP ${status ?? '(unknown)'}: ${errorText} [credential used: ${credentialDesc()}]`, authFailure: true };
            }
            log(`${logPrefix}: PR auth self-heal completed for member '${member}'; retrying PR creation once.`);
            continue;
        }

        return { ok: false, alreadyExists: false, prUrl: null, error: `HTTP ${status ?? '(unknown)'}: ${errorText}${(await statusHint(parsedResponse)).hint}${isPrAuthFailure(status, errorText) ? ` [credential used: ${credentialDesc()}]${credentialFixSuffix(lastHandoff)}` : ''}`, authFailure: isPrAuthFailure(status, errorText) };
    }
}

/**
 * apra-fleet-417.7: builds the `resolveMemberProvider(member)` callback
 * threaded through syncMemberBefore/syncMemberAfter/finalizeAbort into
 * runGitStep, so classifyGitFailure() classifies a git failure via the
 * member's OWN resolved VCS provider chain (VCSModule.resolveProvider())
 * instead of always falling back to the default 'github' chain -- this is
 * what makes azure-devops.mjs's TF401019 -> AUTH_DENIED and bitbucket.mjs's
 * app-password -> AUTH_EXPIRED rules reachable at runtime, not just from a
 * caller that names the provider directly against classifyFailure().
 *
 * The resolution is cached per member for the lifetime of the returned
 * callback (a member's registered VCS provider does not change mid-sprint),
 * so a member whose provider fails to resolve (fleet unreachable, no
 * registered provider) is not re-queried on every subsequent git failure --
 * it fails closed to `undefined` (today's default chain) exactly once per
 * member, then reuses that cached `undefined`.
 *
 * `callTool` is injected (the caller's MCP client), so this stays
 * transport-agnostic and unit-testable without a live fleet server.
 *
 * @param {{ callTool: (name: string, args: object) => Promise<any>, log?: Function }} opts
 * @returns {(member: string) => Promise<string|undefined>}
 */
export function createMemberVcsProviderResolver(opts = {}) {
    const { callTool, log = () => {} } = opts;
    const fleetApi = new ApraFleet({ callTool });
    /** @type {Map<string, string|undefined>} member -> resolved provider (or undefined if unresolvable). */
    const cache = new Map();

    return async function resolveMemberProvider(member) {
        if (cache.has(member)) return cache.get(member);
        try {
            const { provider } = await resolveProvider(member, { fleetApi });
            cache.set(member, provider);
            return provider;
        } catch (err) {
            log(`[Sync] could not resolve member '${member}'s VCS provider for git-failure classification (falling back to the default provider chain, no verdict change for GitHub members): ${err.message}`);
            cache.set(member, undefined);
            return undefined;
        }
    };
}

/**
 * Builds the REACTIVE `onAuthFailure` self-heal callback runGitStep and
 * runDoltStep invoke on an 'auth' classification: re-provisions the failing
 * member's VCS credentials via provisionVcsAuthForMember (whose owner/repo is
 * derived from the member's own git remote, never hardcoded). Logs both the
 * attempt and its outcome, so a self-heal is never silent. Any failure
 * propagates as a thrown error, which is how runGitStep/runDoltStep recognize
 * "self-heal failed" and stop retrying.
 *
 * `callTool` is injected (the caller's MCP client), so this stays
 * transport-agnostic and unit-testable without a live fleet server.
 *
 * @param {{ callTool: (name: string, args: object) => Promise<any>, command: Function, log?: Function }} opts
 * @returns {((info: { member: string, label: string, cmd?: string, error: string, source?: 'git'|'dolt', failureKind?: string }) => Promise<void>) & { recordHealOutcome: (info: { member: string, label: string, error: string, recovered: boolean }) => Promise<void> }}
 */
export function createVcsAuthSelfHealCallback(opts = {}) {
    const { callTool, command, log = () => {}, azdevopsPatSecretName, now = () => Date.now(), futileHealTtlMs = FUTILE_HEAL_TTL_MS } = opts;
    const fleetApi = new ApraFleet({ callTool });
    // GitHub #616: last-resort heals of UNCLASSIFIED failures that ran and did
    // NOT recover, keyed by member + normalised error, so the same futile
    // re-provisioning is not repeated on every D-pull. Only 'unknown' failures
    // are remembered -- a genuine auth failure is always healed -- and each
    // entry expires after futileHealTtlMs, so a later, different cause behind
    // the same text still gets a heal.
    /** @type {Map<string, { label: string, at: number }>} */
    const futileHeals = new Map();

    function rememberedFutileHeal(key) {
        const entry = futileHeals.get(key);
        if (!entry) return null;
        if (now() - entry.at >= futileHealTtlMs) {
            futileHeals.delete(key);
            return null;
        }
        return entry;
    }

    async function onAuthFailure({ member, label, error, source, failureKind }) {
        if (failureKind === 'unknown') {
            const entry = rememberedFutileHeal(selfHealMemoryKey(member, error));
            if (entry) {
                throw new Error(
                    `skipping self-heal for member '${member}' (${label}): re-provisioning credentials already failed to recover ` +
                    `this same unclassified failure earlier in this run (${entry.label}); fix the cause on the member instead.`,
                );
            }
        }
        const isAuth = failureKind === undefined || failureKind === 'auth';
        log(isAuth
            ? `[Sync] self-heal: auth failure detected for member '${member}' (${label}${source ? `, ${source}` : ''}); calling provision_vcs_auth to re-provision credentials: ${error}`
            : `[Sync] self-heal: unclassified failure for member '${member}' (${label}${source ? `, ${source}` : ''}); re-provisioning credentials as a last resort via provision_vcs_auth: ${error}`);

        // apra-fleet-5co8.4.2: some providers (e.g. Azure DevOps PATs) can
        // never be fixed by this reactive re-provisioning call alone -- it
        // only redeploys the SAME stored secret, it never mints a new one.
        // Print that provider's own remedy hint via the generic
        // `authRemedy` descriptor field (no provider-name conditional here,
        // see vcs-providers/index.mjs) BEFORE attempting the self-heal below,
        // so the operator has the real remedy even if that attempt also
        // fails. A provider that declares no `authRemedy` (or
        // `serverSideReMintable: true`, e.g. GitHub's App-minted token) prints
        // nothing extra here -- unchanged from before this task.
        // apra-fleet-5co8.13: resolve the provider ONCE here and thread it into
        // provisionVcsAuthForMember below via `resolvedProvider`, so a single
        // self-heal attempt makes exactly one member_detail round trip instead
        // of two. A resolution failure here must NOT short-circuit the
        // self-heal attempt -- `resolved` simply stays undefined and
        // provisionVcsAuthForMember falls back to its own lookup.
        let resolved;
        try {
            resolved = await resolveProvider(member, { fleetApi });
        } catch (resolveErr) {
            log(`[Sync] self-heal: could not resolve member '${member}' (${label})'s VCS provider to check for an auth remedy hint (continuing with the self-heal attempt): ${resolveErr.message}`);
        }
        if (resolved) {
            const { provider } = resolved;
            const impl = getVcsProvider(provider);
            if (impl && impl.authRemedy && impl.authRemedy.serverSideReMintable === false) {
                log(`[Sync] self-heal: member '${member}' (${label}) uses '${provider}', whose credentials cannot be re-minted server-side. ${impl.authRemedy.hint}`);
                // apra-fleet-d1pk.3: re-provisioning a LOCAL member of such a
                // provider rewrites the host's own credential helper and
                // cannot mint anything new, so the self-heal refuses it --
                // and refuses too when the lookup fails (fail closed, F4).
                await assertNotLocalNonReMintable({ fleetApi, member, provider });
            }
        }
        // When the provider could not be resolved above, the local check has
        // not run yet: provisionVcsAuthForMember runs it once its own lookup
        // has named the provider.
        const { provider, existingCredential } = await provisionVcsAuthForMember({ fleetApi, command, member, log, logPrefix: '[Sync] self-heal', azdevopsPatSecretName, resolvedProvider: resolved, refuseLocalNonReMintable: !resolved });
        if (existingCredential) {
            // The failed command already ran with it: nothing was healed.
            const impl = getVcsProvider(provider);
            const setup = impl && impl.existingCredentialRemedy ? ` ${impl.existingCredentialRemedy.setup}` : '';
            throw new Error(`nothing was re-provisioned for member '${member}': the only credential is the one already deployed (${existingCredential}); if it was refused, renew it, or deploy one whose scope covers the repository.${setup}`);
        }

        log(`[Sync] self-heal: credentials re-provisioned for member '${member}' (${label}); the failed command will be retried once.`);
    }

    /**
     * Called by runGitStep/runDoltStep after the post-heal retry; a heal that
     * did not recover is remembered so it is not attempted again this run.
     * @param {{ member: string, label: string, error: string, recovered: boolean, failureKind?: string }} info
     */
    onAuthFailure.recordHealOutcome = async function recordHealOutcome({ member, label, error, recovered, failureKind }) {
        if (recovered || failureKind !== 'unknown') return;
        futileHeals.set(selfHealMemoryKey(member, error), { label, at: now() });
    };

    return onAuthFailure;
}

/** How long a futile unclassified self-heal is remembered (30 minutes). */
export const FUTILE_HEAL_TTL_MS = 30 * 60 * 1000;

/**
 * Key for remembering a futile self-heal: the member plus the failure's
 * DISTINGUISHING text. Warning/hint lines (shell-profile noise, git hints) are
 * dropped and the fatal/error lines kept (else the TAIL of what remains), so
 * two failures sharing a long common prefix never collapse into one key. The
 * run-varying parts (pids, counts, hex ids, whitespace runs) are normalised
 * away, but the number after "exit code"/"exit status" is kept, so distinct
 * exit codes stay distinct.
 * @param {string} member
 * @param {string} error
 * @returns {string}
 */
export function selfHealMemoryKey(member, error) {
    const lines = String(error || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
        .filter((l) => !/^(?:remote:\s*)?(?:warning|hint)\b/i.test(l));
    const decisive = lines.filter((l) => /\b(?:fatal|error)\b/i.test(l));
    let text = (decisive.length > 0 ? decisive : lines).join(' ');
    text = text.replace(/(\bexit (?:code|status)\s*:?\s*)(\d+)|\b[0-9a-f]{7,}\b|\d+/gi,
        (m, prefix, code) => (prefix ? `${prefix}${code}` : (/^\d+$/.test(m) ? '<n>' : '<hex>')));
    text = text.toLowerCase().replace(/\s+/g, ' ').trim();
    if (text.length > 500) text = text.slice(-500);
    return `${member}|${text}`;
}

/**
 * Typed error code the VCS preflight logs (once per member per run) when a
 * non-re-mintable member's existing credential fails its probe and cannot be
 * fixed by the fleet. Stable, so log readers and tests match it, not prose.
 */
export const VCS_CREDENTIAL_PROBE_FAILED = 'vcs_credential_probe_failed';

/**
 * Typed error code for the local-member guard failing CLOSED: member_detail
 * could not say whether a member is local, so a credential the fleet cannot
 * mint is NOT provisioned (on a local member it would overwrite the host's own
 * credential helper). Stable, so log readers and tests match it, not prose.
 */
export const VCS_MEMBER_LOOKUP_FAILED = 'vcs_member_lookup_failed';

/**
 * Throw unless `member` is known NOT to be a local member, when `provider` is
 * one whose credential the fleet cannot mint (authRemedy.serverSideReMintable
 * === false). Re-provisioning a local member of such a provider rewrites the
 * host's own credential helper, so: a local record -> refuse; a member_detail
 * failure or non-record answer -> refuse with VCS_MEMBER_LOOKUP_FAILED (fail
 * closed, never provision on an unknown member type). Any other provider is a
 * no-op. Messages are ASCII-only.
 * @param {{ fleetApi: object, member: string, provider: string }} opts
 */
async function assertNotLocalNonReMintable({ fleetApi, member, provider }) {
    const impl = getVcsProvider(provider);
    if (!impl || !impl.authRemedy || impl.authRemedy.serverSideReMintable !== false) return;
    let record = null;
    let why = 'member_detail did not return a member record';
    try {
        record = await readMemberRecord(member, fleetApi);
    } catch (err) {
        why = `member_detail failed: ${err && err.message ? err.message : String(err)}`;
    }
    if (!record) {
        const err = new Error(
            `ERROR ${VCS_MEMBER_LOOKUP_FAILED}: could not confirm member '${member}' is not a local member (${why}); `
            + `not provisioning its '${provider}' credential, which on a local member would overwrite the host's own credential. `
            + 'Retry once the fleet server answers member_detail for this member.',
        );
        err.message = err.message.replace(/[^\x20-\x7e]+/g, ' ');
        err.code = VCS_MEMBER_LOOKUP_FAILED;
        throw err;
    }
    if (record.type === 'local') {
        throw new Error(`member '${member}' is a local member on '${provider}': not re-provisioning it, which would overwrite the host's own credential; fix the host's credential instead.`);
    }
}

/**
 * Parsed member_detail JSON for `member` (type, os, shell, vcsProvider, ...),
 * or null when the response is not JSON (e.g. an unknown member's plain-text
 * answer). A failing memberDetail() call rejects; callers decide.
 * @param {string} member
 * @param {{ memberDetail: Function }} fleetApi
 * @returns {Promise<object|null>}
 */
async function readMemberRecord(member, fleetApi) {
    const res = await fleetApi.memberDetail({ member_name: member, format: 'json' });
    try {
        const parsed = JSON.parse(resultText(res));
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
}

// How far ahead of a credential's known expiry the preflight treats it as
// "expiring soon" and re-provisions early, rather than letting it lapse
// mid-dispatch. Mirrors the server's own EXPIRY_WARNING_MS threshold
// (checkVcsTokenExpiry) so the two "about to expire?" judgments never
// disagree.
const VCS_AUTH_EXPIRY_PREFLIGHT_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Proactive VCS-auth PREFLIGHT. Unlike createVcsAuthSelfHealCallback above,
 * which is REACTIVE (it fires only after a git/dolt command has already failed
 * with an 'auth' classification), this runs BEFORE a dispatch's git commands
 * and calls provision_vcs_auth only when this member's last-known credential
 * is missing, unknown, or expiring within VCS_AUTH_EXPIRY_PREFLIGHT_MS. It
 * closes the gap a reactive self-heal alone leaves: a credential that lapses
 * BETWEEN dispatches is refreshed before the next dispatch instead of after a
 * command fails.
 *
 * The freshness cache is scoped to the callback instance returned here, so
 * each member's first call always provisions (no cache entry yet) and later
 * calls are skipped until the cached expiry approaches. A response carrying no
 * expiry (PAT mode, which never expires) is cached as "known-good, never needs
 * refresh".
 *
 * NEVER throws: a preflight failure (fleet unreachable, provision_vcs_auth
 * itself failing) is logged and swallowed so it can never abort a dispatch
 * that would have succeeded on its still-valid existing credential. The
 * reactive self-heal remains the actual safety net if the credential is
 * genuinely stale.
 *
 * @param {{ callTool: (name: string, args: object) => Promise<any>, command: Function, log?: Function, now?: () => number }} opts
 * @returns {(member: string) => Promise<void>}
 */
export function createVcsAuthPreflightCallback(opts = {}) {
    const { callTool, command, log = () => {}, now = () => Date.now(), azdevopsPatSecretName } = opts;
    const fleetApi = new ApraFleet({ callTool });
    /** @type {Map<string, Date|null>} member -> last-known expiresAt (null = no expiry tracked, e.g. PAT mode). */
    const knownGoodUntil = new Map();
    // Scope half of the freshness cache: member -> { repo, scopeRepos } from
    // the last provision. repo is the sprint repo derived from the member's
    // remote; scopeRepos is the repo list the deployed credential covers
    // (null = provider-wide). Expiry alone is not enough: a credential that
    // is still fresh but no longer covers the sprint repo gets a 403 on the
    // next push, so such an entry is never treated as fresh.
    /** @type {Map<string, { repo: string|null, scopeRepos: string[]|null }>} */
    const knownScope = new Map();
    // apra-fleet-d1pk.3 / apra-fleet-3ubz: PROBE-FIRST branch for members
    // whose credential the fleet cannot mint (provider
    // authRemedy.serverSideReMintable === false, e.g. Bitbucket API tokens,
    // Azure DevOps PATs). Provisioning such a member just redeploys a stored
    // secret (and a LOCAL member is never provisioned: see below), so the
    // preflight first asks whether the credential ALREADY in place works, and
    // judges it by FUNCTION, per channel, never by the shape of a username:
    //   git channel -- a non-interactive `git ls-remote origin HEAD`; for a
    //                  credentialProbe provider through ONLY the
    //                  fleet-labelled helper (getSeCommands()
    //                  .gitLsRemoteLabelledProbe), so a host credential
    //                  manager cannot answer for a dead fleet helper;
    //   PR channel  -- the provider's REST probe through vcs_credential_exec
    //                  (credentialProbe providers only).
    // Decided once per member per run, the verdict recording which channels
    // failed:
    //   'ok'     -- every channel passed, or a remote member was provisioned
    //               after a failed probe and passed the re-probe: never probe
    //               or provision again this run.
    //   'failed' -- one typed ERROR line naming the failed channel(s) and the
    //               remedy was logged ("No PR will be opened" only when the PR
    //               channel failed); never re-probed, re-provisioned or
    //               re-logged.
    // The "provision_vcs_auth skipped" line for a decided member is logged
    // once per run per member, not once per dispatch.
    // A GitHub-App (server-side re-mintable) member never enters this branch
    // and keeps the expiry-based refresh below exactly as before.
    /** @type {Map<string, { probe: boolean, provider?: string, impl?: object, local?: boolean, target?: { os: string, shell: string } }>} */
    const plans = new Map();
    /** @type {Map<string, { verdict: 'ok'|'failed', failed: Array<'git'|'pr'>, skipLogged: boolean }>} */
    const probeVerdicts = new Map();
    /** @type {Set<string>} members whose username WARN was logged this run. */
    const usernameWarned = new Set();
    // member -> the vcs_credential_exec result of its last REST probe: the
    // credential the server resolved for the member's origin URL (label,
    // scope, member-scoped, expiry, fix). The git channel and the username
    // check probe that same label, so the preflight judges exactly the
    // credential git and Publish PR use for the URL.
    /** @type {Map<string, object>} */
    const resolvedCredentials = new Map();
    const probedLabel = (member, plan) => {
        const h = resolvedCredentials.get(member);
        return h && typeof h.credentialLabel === 'string' && h.credentialLabel ? h.credentialLabel : vcsCredentialLabelForProvider(plan.provider);
    };
    const probedCredential = (member, plan) => describeCredentialUse(resolvedCredentials.get(member), vcsCredentialLabelForProvider(plan.provider));

    async function planFor(member) {
        if (plans.has(member)) return plans.get(member);
        let plan = { probe: false };
        const record = await readMemberRecord(member, fleetApi);
        if (record) {
            // The provider of the member's own origin remote decides (the
            // same anchored auth-host match the provisioning path's LAYER 2
            // fallback uses, so an unregistered local Bitbucket member is
            // never provisioned); the registered vcsProvider is only the
            // default for a remote no known host claims (e.g. self-hosted).
            let remoteRes = null;
            try {
                remoteRes = await command('git remote get-url origin', { member_name: member, silent: true, failSoft: true });
            } catch { /* unreadable origin: the registered provider below */ }
            const remoteUrl = remoteRes && remoteRes.ok ? String(remoteRes.output || '').trim() : '';
            let provider = remoteUrl ? detectVcsProviderFromRemote(remoteUrl) : null;
            if (provider && !getVcsProvider(provider)) provider = null;
            if (!provider && typeof record.vcsProvider === 'string' && getVcsProvider(record.vcsProvider)) provider = record.vcsProvider;
            const impl = provider ? getVcsProvider(provider) : null;
            if (impl && impl.authRemedy && impl.authRemedy.serverSideReMintable === false) {
                plan = {
                    probe: true,
                    provider,
                    impl,
                    local: record.type === 'local',
                    target: { os: typeof record.os === 'string' ? record.os : '', shell: typeof record.shell === 'string' ? record.shell : '' },
                };
            }
        }
        plans.set(member, plan);
        return plan;
    }

    // `remedy` (when given) replaces the provider's generic authRemedy.hint:
    // a credentialProbe provider words its own member-specific fix.
    // `failed` names the channels that failed ('git', 'pr'); `noPr` appends
    // the Publish PR consequence, and is set ONLY when the PR (REST) channel
    // failed -- a git-only failure says nothing about the PR credential.
    function logProbeFailure(member, plan, why, { remedy = null, noPr = false, failed = ['git'] } = {}) {
        const where = plan.local ? 'local member' : 'member';
        const label = probedLabel(member, plan);
        const handoff = resolvedCredentials.get(member);
        const url = handoff ? credentialUrlForLog(handoff) : '';
        const channels = failed.map((c) => (c === 'pr' ? 'PR (REST API) probe' : `git ls-remote probe through only the fleet-written '${label}' helper (git through the host's own credential chain was not checked)`)).join(' and ');
        const consequence = noPr
            ? ` No PR will be opened this sprint for member '${member}': Publish PR reads this same '${label}' credential (the sprint continues and the skipped PR is reported in its final status).`
            : '';
        const line = `[Sync] preflight: ERROR ${VCS_CREDENTIAL_PROBE_FAILED}: ${where} '${member}' (provider '${plan.provider}') failed the ${channels} of its existing credential ${probedCredential(member, plan)}${url ? ` for ${url}` : ''}: ${why}.${credentialFixSuffix(handoff)} ${remedy || plan.impl.authRemedy.hint}${consequence}`;
        // ASCII only, whatever git or the member shell printed.
        log(line.replace(/[^\x20-\x7e]+/g, ' '));
    }

    function lastLines(res, fallback) {
        return String((res && (res.error || res.output)) || fallback).trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' / ').slice(0, 300);
    }

    // The member id of the fleet-labelled helper for `label`: set when the
    // record says the helper is member-scoped (the member's own per-member
    // file), undefined for the shared legacy file. Read fresh: a provision
    // earlier in this run may have just replaced a legacy helper.
    async function labelledHelperMemberId(member, label) {
        try {
            const rec = await readMemberRecord(member, fleetApi);
            const entry = rec && Array.isArray(rec.vcsCredentials) ? rec.vcsCredentials.find((e) => e && e.label === label && !e.removalPending) : null;
            if (entry && entry.memberScoped === true && typeof rec.id === 'string') return rec.id;
        } catch {
            // No record: the shared legacy helper path.
        }
        return undefined;
    }

    /** @type {Map<string, string>} member -> home directory (successful reads only). */
    const memberHomes = new Map();
    async function readMemberHome(member, se) {
        if (memberHomes.has(member)) return memberHomes.get(member);
        let res;
        try {
            res = await command(se.memberHomeProbe(), { member_name: member, silent: true, failSoft: true });
        } catch (err) {
            res = { ok: false, error: err && err.message ? err.message : String(err) };
        }
        if (!res || !res.ok) throw new Error(`the member home directory could not be read (${lastLines(res, 'no output')})`);
        const home = String(res.output || '').replace(/[\r\n]+$/, '');
        memberHomes.set(member, home);
        return home;
    }

    // GIT channel. For a credentialProbe provider: `git ls-remote origin
    // HEAD` through ONLY the fleet-labelled helper (helper list reset), with
    // its path resolved here from the member home, so a host credential
    // manager or global store cannot answer for a dead fleet helper. Any
    // other provider keeps the host-chain probe (gitLsRemoteProbe).
    // Returns { ok, reason, descriptor }. Never throws.
    async function checkGitChannel(member, plan, labelled) {
        const se = getSeCommands(plan.target);
        if (!labelled) {
            let res;
            try {
                res = await command(se.gitLsRemoteProbe(), { member_name: member, silent: true, failSoft: true });
            } catch (err) {
                res = { ok: false, error: err && err.message ? err.message : String(err) };
            }
            return res && res.ok ? { ok: true, reason: '' } : { ok: false, reason: lastLines(res, 'git ls-remote origin failed') };
        }
        const label = probedLabel(member, plan);
        const helperMemberId = await labelledHelperMemberId(member, label);
        let built;
        try {
            built = se.gitLsRemoteLabelledProbe(label, helperMemberId, await readMemberHome(member, se));
        } catch (err) {
            return { ok: false, reason: `the git probe through only the fleet-written '${label}' helper could not be built: ${err && err.message ? err.message : String(err)}` };
        }
        let res;
        try {
            res = await command(built.command, { member_name: member, silent: true, failSoft: true });
        } catch (err) {
            res = { ok: false, error: err && err.message ? err.message : String(err) };
        }
        if (res && res.ok) return { ok: true, reason: '', descriptor: built.descriptor };
        return {
            ok: false,
            reason: `git ls-remote origin through only the fleet-written '${label}' helper (${built.descriptor}) failed: ${lastLines(res, 'git ls-remote origin failed')}`,
            descriptor: built.descriptor,
        };
    }

    // PR channel: the provider's credentialProbe REST probe (see
    // vcs-providers/index.mjs) through vcs_credential_exec with the provider
    // label and the {{vcs_token_inline}} placeholder -- the same server-side
    // handoff and the same labelled credential as the Publish PR path, so the
    // token never reaches this process.
    // Returns { ok, reasons: string[], remedy: string|null }. Never throws.
    async function checkPrChannel(member, plan, remedyCtx, remoteUrl) {
        const probe = plan.impl.credentialProbe;
        let label = vcsCredentialLabelForProvider(plan.provider);
        const { repoRef } = remedyCtx;
        const reasons = [];
        let remedy = null;
        if (!repoRef) {
            // The raw origin may embed a credential (https://user:TOKEN@host/...,
            // which git prints verbatim): quote it with the userinfo masked.
            const shown = remoteUrl ? ` '${redactUrlUserinfo(remoteUrl)}'` : ' (unreadable)';
            reasons.push(`the REST credential probe could not run: no ${plan.provider} repository could be derived from the member's origin remote${shown}`);
        } else if (!fleetApi || typeof fleetApi.vcsCredentialExec !== 'function') {
            reasons.push('the REST credential probe could not run: this fleet client exposes no vcs_credential_exec tool');
        } else {
            const built = probe.build({ repoRef, token: '{{vcs_token_inline}}', os: plan.target.os, shell: plan.target.shell });
            let handoff = {};
            try {
                // Selected by the origin URL: the server resolves the credential
                // git uses for it, which is what Publish PR will read too.
                const execRes = await vcsCredentialExecSelected(fleetApi, { member_name: member, url: remoteUrl, label, command: built.command });
                handoff = (execRes && execRes.structuredContent) || {};
                if (handoff.reason === 'no_matching_credential') handoff = { ...handoff, text: resultText(execRes) };
            } catch (err) {
                handoff = { ok: false, reason: 'dispatch_failed', stderr: err && err.message ? err.message : String(err) };
            }
            resolvedCredentials.set(member, handoff);
            if (typeof handoff.credentialLabel === 'string' && handoff.credentialLabel) label = handoff.credentialLabel;
            if (handoff.ok) {
                log(`[Sync] preflight: member '${member}' REST probe uses VCS credential ${describeCredentialUse(handoff, label)} for ${credentialUrlForLog(handoff, remoteUrl)}.`);
            }
            if (handoff.reason === 'no_matching_credential') {
                reasons.push(`no credential of the member covers its origin ${credentialUrlForLog(handoff, remoteUrl)} (${String(handoff.text || '').replace(/^\[FAIL\]\s*/, '').slice(0, 600) || 'no detail'})`);
            } else if (!handoff.ok) {
                reasons.push(`the fleet-written '${label}' credential helper could not be used for the REST probe (vcs_credential_exec reason: ${handoff.reason || 'unknown'})`);
            } else {
                const parsed = parseVcsCurlOutput(handoff.stdout);
                const [lo, hi] = built.interpret.successStatusRange;
                // The provider-neutral PR response rule (vcs-providers/index.mjs
                // classifyPrResponseBody): a 2xx HTML or sign-in page (e.g. an
                // HTTP 203 login form answering a bad PAT) is a refusal, never
                // a working credential.
                const inRange = parsed.status !== null && parsed.status >= lo && parsed.status <= hi;
                const signInPage = inRange && classifyPrResponseBody(parsed.bodyText).signIn;
                if (!(typeof handoff.exitCode !== 'number' || handoff.exitCode === 0) || parsed.status === null) {
                    reasons.push(`the REST credential probe (${built.logSafeCommand}) did not complete (exit ${handoff.exitCode ?? 'unknown'}${handoff.stderr ? `: ${String(handoff.stderr).trim().slice(0, 200)}` : ''})`);
                } else if (!inRange || signInPage) {
                    const out = typeof plan.impl.httpFailureHint === 'function'
                        ? plan.impl.httpFailureHint({ status: parsed.status, body: parsed.body, headers: parsed.headers, ...remedyCtx })
                        : '';
                    const hint = signInPage
                        ? 'the answer is an HTML sign-in page, not the API response (the credential was not accepted)'
                        : (typeof out === 'string' ? out : (out && out.hint) || '');
                    if (out && typeof out === 'object' && out.remedy) remedy = out.remedy;
                    reasons.push(`the '${label}' fleet credential Publish PR uses was refused by the REST probe with HTTP ${parsed.status}${hint ? `: ${hint}` : ''}`);
                }
            }
        }
        return { ok: reasons.length === 0, reasons, remedy };
    }

    // The labelled helper's username= line (read member-side, filtered there
    // so the token line never leaves the member) against the provider's
    // preferred expectedUsername. NEVER a verdict on its own: a credential is
    // judged by whether its channels work. Returns null when the line is the
    // preferred value, else { kind: 'differs'|'placeholder'|'missing', text }.
    // Any value other than an unresolved {{...}} placeholder is NOT printed.
    async function checkHelperUsername(member, plan) {
        const probe = plan.impl.credentialProbe;
        if (typeof probe.expectedUsername !== 'string') return null;
        const label = probedLabel(member, plan);
        const helperMemberId = await labelledHelperMemberId(member, label);
        const read = getSeCommands(plan.target).readCredentialHelperUsername(label, helperMemberId);
        let userRes;
        try {
            userRes = await command(read.command, { member_name: member, silent: true, failSoft: true });
        } catch {
            userRes = { ok: false, output: '' };
        }
        // Only the username= line is ever looked at, even if a broken
        // member-side filter let more through.
        const m = /^username=(.*)$/m.exec(String((userRes && userRes.output) || ''));
        const username = m ? m[1].trim() : '';
        if (!m) {
            return { kind: 'missing', text: `the fleet-written '${label}' credential helper (${read.descriptor}) printed no username= line (missing helper, or written without a username)` };
        }
        if (username === probe.expectedUsername) return null;
        if (/^\{\{\s*[A-Za-z]+\.[A-Za-z0-9_.-]+\s*\}\}$/.test(username)) {
            return { kind: 'placeholder', text: `the fleet-written '${label}' credential helper's username line is the unresolved placeholder literal ${username}, not ${probe.expectedUsername} (it was written without placeholder resolution)` };
        }
        return { kind: 'differs', text: `the fleet-written '${label}' credential helper (${read.descriptor}) has a username line other than ${probe.expectedUsername} (written by an earlier provision_vcs_auth)` };
    }

    // Judge the member's existing credential per channel. Returns
    // { ok, failed: Array<'git'|'pr'>, reasons, remedy, prFailed, warn }.
    // `warn` is the one username WARN text (or null): a username other than
    // the provider's preferred value is never an ERROR, never part of
    // reasons and never a failed verdict; an unresolved placeholder or a
    // missing username line joins the reasons only when a channel actually
    // failed (it is then the likely cause), and is a WARN otherwise.
    // Never throws.
    let storeNames;
    async function judgeCredential(member, plan) {
        const probe = plan.impl.credentialProbe;
        const labelled = !!(probe && typeof probe.build === 'function');
        if (!labelled) {
            const git = await checkGitChannel(member, plan, labelled);
            return { ok: git.ok, failed: git.ok ? [] : ['git'], reasons: git.ok ? [] : [git.reason], remedy: null, prFailed: false, warn: null };
        }
        if (storeNames === undefined) storeNames = await listCredentialStoreNames(fleetApi);
        let remoteRes;
        try {
            remoteRes = await command('git remote get-url origin', { member_name: member, silent: true, failSoft: true });
        } catch {
            // An aborted dispatch reads as an unreadable origin: the PR
            // channel reports it, and a remote member's provision names it.
            remoteRes = null;
        }
        const remoteUrl = remoteRes && remoteRes.ok ? String(remoteRes.output || '').trim() : '';
        const repoRef = remoteUrl && typeof plan.impl.parseRepoRef === 'function' ? plan.impl.parseRepoRef(remoteUrl) : null;
        const remedyCtx = { ...storeNames, memberName: member, repoRef, local: plan.local, secretName: azdevopsPatSecretName };
        // The PR channel runs first: its URL-resolved credential is the one
        // the git channel and the username check then probe.
        const pr = await checkPrChannel(member, plan, remedyCtx, remoteUrl);
        const git = await checkGitChannel(member, plan, labelled);
        const user = await checkHelperUsername(member, plan);
        const failed = [...(git.ok ? [] : ['git']), ...(pr.ok ? [] : ['pr'])];
        const reasons = [...(git.ok ? [] : [git.reason]), ...pr.reasons];
        let warn = null;
        if (user) {
            if (failed.length && user.kind !== 'differs') reasons.push(user.text);
            else warn = user.text;
        }
        let remedy = pr.remedy;
        if (!remedy && failed.length && typeof probe.remedy === 'function') remedy = probe.remedy(remedyCtx);
        return { ok: failed.length === 0, failed, reasons, remedy, prFailed: !pr.ok, warn };
    }

    function logUsernameWarn(member, plan, warn) {
        if (!warn || usernameWarned.has(member)) return;
        usernameWarned.add(member);
        const line = `[Sync] preflight: WARN member '${member}' (provider '${plan.provider}'): ${warn}. The credential works, so nothing is changed; re-provision this member with provision_vcs_auth to normalise it.`;
        log(line.replace(/[^\x20-\x7e]+/g, ' '));
    }

    async function probeFirst(member, plan) {
        const cached = probeVerdicts.get(member);
        if (cached) {
            // Once per run per member: later dispatches stay silent.
            if (!cached.skipLogged) {
                cached.skipLogged = true;
                log(cached.verdict === 'ok'
                    ? `[Sync] preflight: provision_vcs_auth skipped for member '${member}' for the rest of this run: its '${plan.provider}' credential already passed this run's probe.`
                    : `[Sync] preflight: provision_vcs_auth skipped for member '${member}' for the rest of this run: its '${plan.provider}' credential probe already failed this run (${cached.failed.join(' and ')} channel, reported once above).`);
            }
            return;
        }
        const restProbe = !!(plan.impl.credentialProbe && typeof plan.impl.credentialProbe.build === 'function');
        log(restProbe
            ? `[Sync] preflight: probing member '${member}''s existing credential for its origin URL (PR channel: a REST probe through the credential the server resolves for that URL, the one Publish PR uses; git channel: git ls-remote origin through only that credential's fleet-written helper, non-interactive) instead of provisioning.`
            : `[Sync] preflight: probing member '${member}''s existing '${plan.provider}' credential (git ls-remote origin, non-interactive) instead of provisioning.`);
        const first = await judgeCredential(member, plan);
        logUsernameWarn(member, plan, first.warn);
        if (first.ok) {
            probeVerdicts.set(member, { verdict: 'ok', failed: [], skipLogged: false });
            log(`[Sync] preflight: member '${member}''s existing '${plan.provider}' credential works; provision_vcs_auth skipped for this run.`);
            return;
        }
        const why = first.reasons.join('; ');
        if (plan.local) {
            // Never provision a LOCAL non-re-mintable member: it would
            // overwrite the host operator's own credential.
            //
            // DECISION (documented in docs/fleet-sprint-getting-started.md):
            // a failed credential probe on a local member does NOT stop the
            // sprint. It is reported once, here, at preflight time with the
            // exact by-hand fix; the sprint keeps going. Only when the PR
            // channel failed does Publish PR skip the PR (its credential is
            // this same dead one) and the final status surface it. Stopping
            // the launch would throw away a whole sprint over a PR that the
            // operator can open by hand after fixing the helper.
            probeVerdicts.set(member, { verdict: 'failed', failed: first.failed, skipLogged: false });
            logProbeFailure(member, plan, `${why}; not provisioning a local member, which would overwrite the host's own credential`, { remedy: first.remedy, noPr: first.prFailed, failed: first.failed });
            return;
        }
        // A remote member gets exactly ONE non-interactive provision attempt;
        // for a credentialProbe provider both channels are re-judged after it
        // and that re-judgement decides the verdict.
        try {
            const { expiresAt, repo, scopeRepos } = await provisionVcsAuthForMember({ fleetApi, command, member, log, logPrefix: '[Sync] preflight', azdevopsPatSecretName, refuseLocalNonReMintable: true });
            knownGoodUntil.set(member, expiresAt);
            knownScope.set(member, { repo: repo || null, scopeRepos: scopeRepos || null });
        } catch (err) {
            probeVerdicts.set(member, { verdict: 'failed', failed: first.failed, skipLogged: false });
            logProbeFailure(member, plan, `${why}; provision_vcs_auth also failed: ${err.message}`, { remedy: first.remedy, noPr: first.prFailed, failed: first.failed });
            return;
        }
        if (restProbe) {
            const again = await judgeCredential(member, plan);
            logUsernameWarn(member, plan, again.warn);
            if (!again.ok) {
                probeVerdicts.set(member, { verdict: 'failed', failed: again.failed, skipLogged: false });
                logProbeFailure(member, plan, `${why}; provision_vcs_auth ran once, but the re-probe still fails: ${again.reasons.join('; ')}`, { remedy: again.remedy, noPr: again.prFailed, failed: again.failed });
                return;
            }
        }
        probeVerdicts.set(member, { verdict: 'ok', failed: [], skipLogged: false });
        log(`[Sync] preflight: provision_vcs_auth succeeded for member '${member}' after its credential probe failed.`);
    }

    return async function ensureVcsAuthFresh(member) {
        let plan;
        try {
            plan = await planFor(member);
        } catch (err) {
            // Fail CLOSED: without the record this cannot tell a local member
            // (whose host credential must never be overwritten) from a remote
            // one, so nothing is provisioned. Not cached: the next call
            // retries the lookup. Still never throws (see above).
            const line = `[Sync] preflight: ERROR ${VCS_MEMBER_LOOKUP_FAILED}: could not read member '${member}''s record (member_detail) to choose probe vs provision; provision_vcs_auth skipped for member '${member}' (fail closed, a local member's host credential must not be overwritten): ${err && err.message ? err.message : String(err)}`;
            log(line.replace(/[^\x20-\x7e]+/g, ' '));
            return;
        }
        if (plan.probe) {
            try {
                await probeFirst(member, plan);
            } catch (err) {
                log(`[Sync] preflight: credential probe for member '${member}' failed unexpectedly (continuing): ${err.message}`);
            }
            return;
        }
        if (knownGoodUntil.has(member)) {
            const expiresAt = knownGoodUntil.get(member);
            // Scope check: a cached credential whose recorded repo scope does
            // not include the sprint repo (case-insensitive) is not fresh,
            // whatever its expiry. null scope (provider-wide) or an unknown
            // sprint repo keeps the expiry-only decision.
            const scope = knownScope.get(member);
            const scopeCovers = !scope || !scope.repo || !scope.scopeRepos
                || scope.scopeRepos.some((r) => r.toLowerCase() === scope.repo.toLowerCase());
            if (!scopeCovers) {
                log(`[Sync] preflight: cached credential for member '${member}' does not cover repo '${scope.repo}' (scope: ${scope.scopeRepos.join(', ')}); re-provisioning even though it has not expired.`);
            } else if (expiresAt === null || expiresAt.getTime() - now() > VCS_AUTH_EXPIRY_PREFLIGHT_MS) {
                // Still fresh (or a no-expiry credential type) -- skip, so
                // this is not an unconditional provisioning call on every
                // dispatch. Still state WHY nothing was provisioned, so the
                // "needs a fresh VCS credential" line is never left dangling.
                log(expiresAt === null
                    ? `[Sync] preflight: provision_vcs_auth skipped for member '${member}': PAT mode, credential has no expiry.`
                    : `[Sync] preflight: provision_vcs_auth skipped for member '${member}': cached credential fresh until ${expiresAt.toISOString()}.`);
                return;
            }
        }
        log(`[Sync] preflight: ensuring member '${member}' has a fresh VCS credential before dispatch; calling provision_vcs_auth.`);
        try {
            const { expiresAt, repo, scopeRepos, existingCredential } = await provisionVcsAuthForMember({ fleetApi, command, member, log, logPrefix: '[Sync] preflight', azdevopsPatSecretName, refuseLocalNonReMintable: true });
            knownGoodUntil.set(member, expiresAt);
            knownScope.set(member, { repo: repo || null, scopeRepos: scopeRepos || null });
            if (existingCredential) return; // already logged; nothing was provisioned
            log(`[Sync] preflight: provision_vcs_auth succeeded for member '${member}'${expiresAt ? ` (expires ${expiresAt.toISOString()})` : ''}.`);
        } catch (err) {
            log(`[Sync] preflight: provision_vcs_auth failed for member '${member}' (continuing -- the existing credential may still be valid; the reactive self-heal will fire if a git/dolt command actually fails): ${err.message}`);
        }
    };
}

/**
 * Sync-step "will this push be rejected for missing the 'workflows'
 * permission?" preflight (apra-fleet-2wdc.6). Distinct from
 * createVcsAuthPreflightCallback above: that one keeps a member's credential
 * FRESH; this one warns, BEFORE dispatch, when the credential that preflight
 * ensures is fresh was never going to carry a permission this specific push
 * needs -- so an operator sees a clear, named referral instead of a raw
 * GitHub 422 (or a misclassified rejection) surfacing mid-dispatch. See the
 * parent bug apra-fleet-2wdc: the App installation grants 'workflows', but a
 * minted token that never REQUESTED it gets rejected pushing any
 * .github/workflows/** change, on every git_access level that lacks it.
 *
 * NEVER mints a token to find out: resolves the member's VCS provider via the
 * same read-only resolveProvider() lookup provisionVcsAuthForMember itself
 * uses, then reads the access level that member is actually REGISTERED at off
 * the same tool (readRegisteredGitAccess below) -- both read-only member_detail
 * calls, no POST /access_tokens -- and checks that level against
 * accessLevelGrantsWorkflowsPermission()'s local table.
 *
 * WHICH level is checked matters, and is the whole point of apra-fleet-rp7a.4.
 * This used to test `gitAccess` -- an option no caller ever passes, defaulting
 * to DEFAULT_SYNC_GIT_ACCESS ('push'), which apra-fleet-2wdc.1 made a level
 * that DOES carry 'workflows'. That made the check a constant `true` and the
 * referral unreachable in every configuration the engine can produce: inert
 * defence, not working defence. The level now comes from the member registry
 * (member_detail's `gitAccess`, set by register_member/update_member's
 * git_access), so the members genuinely at risk -- registered 'read' or
 * 'issues', or holding a credential minted before apra-fleet-2wdc.1 and not
 * yet re-provisioned -- are the ones that get warned. `opts.gitAccess` is kept
 * ONLY as the fallback for a member whose record carries no explicit level, in
 * which case the provisioning default really is what will be requested.
 *
 * Cost/safety:
 *   - Reads resolve per MEMBER, not per dispatch: any outcome that
 *     proves this member can never produce a warning (non-GitHub, PAT mode, or
 *     a level that carries 'workflows') is cached in `silentMembers` and the
 *     member is skipped outright from then on -- so the steady state for a
 *     healthy fleet is zero reads. The provider lookup also short-circuits
 *     before the level read for any non-GitHub-App member, so no member ever
 *     pays for a level it cannot be judged on. An AT-RISK outcome is
 *     deliberately NOT cached -- re-provisioning the member at a carrying
 *     level is exactly the remediation the referral asks for, and a cached
 *     verdict would keep crying wolf after the operator did it.
 *   - The diff check, when reached, is purely LOCAL: `git rev-list --count`
 *     then `git diff --name-only`, both against refs already present on
 *     `member`'s checkout (the sprint branch `syncMemberBefore` just synced,
 *     and `origin/<baseBranch>` from this sprint's own branch setup) -- no
 *     extra `git fetch`, so no added per-round remote round trip.
 *   - Skipped entirely (no diff command run at all) when `branch` has no
 *     commits ahead of `baseBranch`.
 *   - NEVER throws: any failure (git command error, provider-resolution
 *     failure, malformed output) is logged and swallowed, exactly like
 *     createVcsAuthPreflightCallback above -- a preflight hiccup must never
 *     abort a dispatch that would otherwise succeed.
 *   - Non-GitHub providers are silently skipped -- never warn.
 *
 * @param {{ callTool: (name: string, args: object) => Promise<any>, command: Function, log?: Function, gitAccess?: string }} opts
 * @returns {(member: string, branch: string, baseBranch: string) => Promise<void>}
 */
/**
 * The git access level `member` is REGISTERED at, straight off member_detail
 * (register_member/update_member's git_access, surfaced as `gitAccess` --
 * src/tools/member-detail.ts). Returns null when the member record names no
 * level, or when the response is anything this cannot read as JSON.
 *
 * Deliberately a separate read from resolveProvider()'s, even though both come
 * off the same tool: resolveProvider()'s return shape is a pinned contract
 * several suites assert field-for-field, and widening it to carry a field only
 * this preflight wants would make every one of those callers pay for a
 * concern none of them have. The cost is one extra member_detail call per
 * GitHub-App member per sprint (the caller caches its verdict; see
 * createWorkflowsPermissionPreflightCallback's silentMembers).
 *
 * Best-effort by design -- an absent/unparseable level is NOT an error here,
 * it just means the caller falls back to its provisioning default. A genuinely
 * failing memberDetail() call still rejects, and the caller's catch turns that
 * into the same swallowed degraded-check log as any other preflight hiccup.
 *
 * @param {string} member
 * @param {{ memberDetail: (opts: { member_name: string, format?: string }) => Promise<any> }} fleetApi
 * @returns {Promise<string|null>}
 */
async function readRegisteredGitAccess(member, fleetApi) {
    const res = await fleetApi.memberDetail({ member_name: member, format: 'json' });
    let parsed;
    try {
        parsed = JSON.parse(resultText(res));
    } catch {
        // member_detail answers with plain prose (not JSON) when the member
        // cannot be resolved at all -- but that case has already surfaced as a
        // typed throw from resolveProvider() before this is ever reached, so
        // there is nothing left to report here.
        return null;
    }
    const level = parsed && typeof parsed.gitAccess === 'string' ? parsed.gitAccess.trim() : '';
    return level || null;
}

export function createWorkflowsPermissionPreflightCallback(opts = {}) {
    const { callTool, command, log = () => {}, gitAccess: fallbackGitAccess = DEFAULT_SYNC_GIT_ACCESS } = opts;
    const fleetApi = new ApraFleet({ callTool });

    /**
     * Members already proven incapable of producing this warning (wrong
     * provider, wrong auth mode, or an access level that carries 'workflows').
     * Skipping them avoids re-reading member_detail on every single dispatch;
     * see the cost note above for why at-risk members are NOT cached here.
     * @type {Set<string>}
     */
    const silentMembers = new Set();

    return async function warnIfWorkflowsPermissionMissing(member, branch, baseBranch) {
        try {
            // branch === baseBranch is rejected at launch (sprint-args.mjs
            // validateBranchPair), so it is no longer tolerated as a silent no-op
            // here: a same-named pair falls through to the ahead-count check,
            // which still returns early when nothing is ahead of origin.
            if (!branch || !baseBranch) return;
            if (silentMembers.has(member)) return;

            const { provider, authMode } = await resolveProvider(member, { fleetApi });
            if (provider !== 'github') {
                silentMembers.add(member);
                return;
            }
            if (authMode !== 'github-app') {
                // PAT mode, DELIBERATELY out of scope (apra-fleet-rp7a.4 item
                // 3 -- recorded here rather than left silent). A PAT missing
                // the 'workflow' scope is rejected by exactly the same GitHub
                // rule, so the failure mode is real; what is missing is any
                // way to PREDICT it from here. A PAT's granted scopes are not
                // derivable from anything the fleet registry holds: `git_access`
                // is a GitHub-App-only mapping onto installation-token
                // permissions (src/services/github-app.ts mapAccessLevel), and
                // the PAT itself is an opaque operator-supplied secret whose
                // scopes are only observable by calling GitHub with it and
                // reading the X-OAuth-Scopes response header -- a network call
                // this advisory, never-throwing, never-blocking preflight must
                // not make on every dispatch, and which would need the secret
                // VALUE, which the engine never handles. Warning off the
                // registered level anyway would be a fabricated verdict (the
                // level says nothing about a PAT), and warning unconditionally
                // would cry wolf at every correctly-scoped PAT member. So: no
                // warning. PAT members find out from the push rejection, which
                // classifyFailure() already recognizes and reports. Revisit
                // only if the registry ever records a PAT's scopes at
                // provisioning time -- then check them here the same way.
                silentMembers.add(member);
                return;
            }

            // The level this member's credential is ACTUALLY minted at, per the
            // registry; the caller-supplied default applies only when the
            // member record names no level of its own.
            const registeredGitAccess = await readRegisteredGitAccess(member, fleetApi);
            const effectiveGitAccess = registeredGitAccess || fallbackGitAccess;
            const levelSource = registeredGitAccess ? 'registered' : 'default';
            if (accessLevelGrantsWorkflowsPermission(effectiveGitAccess)) {
                silentMembers.add(member);
                return;
            }

            const countRes = await command(`git rev-list --count origin/${baseBranch}..${branch}`, { member_name: member, silent: true, failSoft: true });
            const aheadCount = countRes && countRes.ok ? parseInt(String(countRes.output || '').trim(), 10) : NaN;
            if (!Number.isFinite(aheadCount) || aheadCount <= 0) return;

            const diffRes = await command(`git diff --name-only origin/${baseBranch}...${branch} -- .github/workflows`, { member_name: member, silent: true, failSoft: true });
            if (!diffRes || !diffRes.ok) return;
            const touchedPaths = String(diffRes.output || '').split('\n').map((line) => line.trim()).filter(Boolean);
            if (touchedPaths.length === 0) return;

            log(
                `[Sync] OPERATOR REFERRAL: branch '${branch}' touches workflow file(s) [${touchedPaths.join(', ')}] but member ` +
                `'${member}''s minted credential (git_access '${effectiveGitAccess}', ${levelSource}) was not requested with the 'workflows' permission -- ` +
                `GitHub WILL reject this push ("refusing to allow a GitHub App to create or update workflow ... without ` +
                `workflows permission"). Re-provision '${member}' with an access level that carries 'workflows' ` +
                // Listed from the table itself, never spelled out again by
                // hand: a remedy naming levels that no longer carry the
                // permission is worse than no remedy at all.
                `(${[...GITHUB_ACCESS_LEVELS_WITH_WORKFLOWS].join(', ')}) before this dispatch publishes.`,
            );
        } catch (err) {
            log(`[Sync] preflight: workflows-permission check failed for member '${member}' on branch '${branch}' (continuing -- advisory only, never blocks dispatch): ${err.message}`);
        }
    };
}

/**
 * LLM-auth counterpart to createVcsAuthSelfHealCallback, invoked by a
 * dispatch-site catch handler on an auth dispatch error: re-provisions LLM
 * credentials for the failing member via provision_llm_auth, after which the
 * caller retries its own dispatch once -- but ONLY when the heal really
 * healed. Never throws: every path resolves a structured outcome.
 *
 *   { healed: true }                                  -> retry once
 *   { healed: false, reason, cause, remedy }          -> terminal, no retry
 *
 * Not healed (apra-fleet-3b8p.1): the provision_llm_auth call failed or
 * returned a failure; the member is local (provision_llm_auth is a no-op
 * there -- local members share the operator's host credentials and only an
 * interactive `/login` on that machine fixes them); or the credentials were
 * deployed but the server's post-deploy auth test did not confirm them
 * (reason 'deployed_unverified' -- e.g. a revoked OAuth token at the source).
 * A dispatch retried on unverified credentials only reproduces the same
 * failure, so that case is a failed heal whose cause is the server's Auth
 * test line verbatim.
 *
 * @param {{ callTool: (name: string, args: object) => Promise<any>, log?: Function }} opts
 * @returns {(info: { member: string, label: string, error: string }) => Promise<{ healed: true } | { healed: false, reason: string, cause: string, remedy: string }>}
 */
export function createLlmAuthSelfHealCallback(opts = {}) {
    const { callTool, log = () => {} } = opts;
    const fleetApi = new ApraFleet({ callTool });

    return async function onLlmAuthFailure({ member, label, error }) {
        log(`[Dispatch] self-heal: LLM auth failure detected for member '${member}' (${label}); calling provision_llm_auth to re-provision credentials: ${error}`);

        let provisionRes;
        try {
            provisionRes = await fleetApi.provisionLlmAuth({ member_name: member });
        } catch (callErr) {
            log(`[Dispatch] self-heal: provision_llm_auth call failed for member '${member}': ${callErr.message}. Not retrying -- fix credentials manually and re-run.`);
            return {
                healed: false,
                reason: 'provision_call_failed',
                cause: `provision_llm_auth call failed: ${callErr.message}`,
                remedy: LLM_AUTH_SELF_HEAL_REMEDY,
            };
        }

        const text = resultText(provisionRes).trim();
        const outcome = provisionOutcome(provisionRes, text);

        // apra-fleet-3swo.13: src/tools/provision-auth.ts's OK_REASONS
        // classifies 'skipped_local_member' as ok:true (it IS a well-formed,
        // non-erroring outcome), so this check must run BEFORE the generic
        // ok/fail branch below -- otherwise a local member's skip would be
        // misread as a genuine credential refresh and the (pointless) retry
        // would fire anyway. The 'outcome.reason === null' half of the OR
        // only matters for the legacy prose fallback (no structuredContent
        // on the result at all), where the skip marker must still be read
        // off the text since there is no structured reason to check.
        if (outcome.reason === 'skipped_local_member' || (outcome.reason === null && /^\[SKIP\]/.test(text))) {
            // Skip marker (local member): provision_llm_auth is a no-op here,
            // so retrying would just reproduce the same failure.
            log(`[Dispatch] self-heal: provision_llm_auth skipped for local member '${member}': ${text || '(no detail)'}. This member's credentials can only be refreshed via an interactive /login on this machine.`);
            return {
                healed: false,
                reason: 'skipped_local_member',
                cause: `provision_llm_auth skipped for local member: ${text || '(no detail)'}`,
                remedy: 'run an interactive /login on this machine (a local member shares the operator\'s own credentials), then re-run',
            };
        }

        if (!outcome.ok) {
            log(`[Dispatch] self-heal: provision_llm_auth failed for member '${member}': ${text || '(no detail)'}. Not retrying.`);
            return {
                healed: false,
                reason: outcome.reason || 'provision_failed',
                cause: `provision_llm_auth failed: ${text || '(no detail)'}`,
                remedy: LLM_AUTH_SELF_HEAL_REMEDY,
            };
        }

        if (outcome.reason === 'deployed_unverified') {
            // Credentials were deployed but the server's post-deploy auth test
            // did not confirm them. Retrying the dispatch on credentials the
            // server itself just failed would only reproduce the failure, so
            // this is a failed heal; its cause is the Auth test line verbatim.
            const authLine = (text.split('\n').find((l) => /Auth test/i.test(l)) || '').trim();
            const cause = authLine || 'provision_llm_auth deployed credentials but its post-deploy auth test did not confirm them';
            log(`[Dispatch] self-heal: provision_llm_auth deployed credentials for member '${member}' (${label}) but could not verify them: ${cause}. Not retrying. Remedy: ${LLM_AUTH_SELF_HEAL_REMEDY}.`);
            return { healed: false, reason: 'deployed_unverified', cause, remedy: LLM_AUTH_SELF_HEAL_REMEDY };
        }

        log(`[Dispatch] self-heal: provision_llm_auth succeeded for member '${member}' (${label}); the failed dispatch will be retried once.`);
        return { healed: true };
    };
}
