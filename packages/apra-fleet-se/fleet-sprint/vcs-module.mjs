/**
 * VCSModule -- orchestrator-side (fleet-se), provider-dispatched command
 * builder for VCS actions raised against a hosted repo provider.
 *
 * Architectural context (apra-fleet-tfx, correction note 2026-08-02): this
 * module lives in the orchestrator (fleet-se, alongside runner.js and the
 * server-side src/services/vcs/ provider seam -- see that seam's
 * VcsProviderService in src/services/vcs/types.ts, which this module's shape
 * mirrors/extends rather than inventing a parallel one). It NEVER runs on the
 * member and NEVER performs network I/O itself. Its only job is: given a
 * provider name and the already-minted credential, deterministically build
 * the exact command (a curl(1) invocation over the provider's REST API) that
 * the member will run via execute_command, plus the metadata a caller needs
 * to interpret that command's output (success / already-exists / error).
 *
 * The member is a dumb executor: it holds no VCS-abstraction code and makes
 * no choice about how the PR gets raised. No vendor CLI (`gh`, `hub`, ...)
 * appears anywhere in the commands this module builds, and there is no
 * server-side fallback -- callers that get an unsupported provider get a
 * clear ASCII "ERROR:" failure, never a silently wrong command.
 *
 * Token-safety invariant (apra-fleet-tfx.7 AC3): the raw token is placed only
 * in the `command` string that is actually dispatched for execution (never
 * echoed by curl itself -- no -v/--trace flag is ever added). Every field
 * meant for logs (`logSafeCommand`) has the token replaced with a fixed
 * redaction marker. Callers must log/echo `logSafeCommand`, never `command`.
 */

import { VCS_FAILURE_KINDS, VCS_RETRYABLE_KINDS } from './errors.mjs';
import {
    DEFAULT_VCS_PROVIDER,
    registerVcsProvider,
    unregisterVcsProvider,
    isKnownVcsProvider,
    listVcsProviders,
    listVcsAuthProviders,
    getVcsProvider,
    resolveVcsProviderChain,
    resolveVcsProviderForHost,
    resolveVcsAuthProviderForHost,
    isAuthBackend,
} from './vcs-providers/index.mjs';

/**
 * Provider-dispatched command build step. `action` is one of
 * 'create-pull-request' | 'comment' | 'find-pull-request' |
 * 'get-pull-request' | 'update-pull-request' | 'list-comments' | 'update-comment' |
 * 'delete-comment'; `params.provider` selects the REST
 * dispatch. Pure and deterministic -- no network I/O, no filesystem access,
 * no randomness (beyond whatever caller-supplied fields it is handed).
 *
 * apra-fleet-647.1.5.1: dispatches through the vcs-providers/ registry --
 * each provider's own command builders live as a `builders` field on its
 * descriptor (see ./vcs-providers/github.mjs) rather than in a second
 * provider-name-keyed table here. Adding a provider's builders is therefore
 * one file under vcs-providers/, never a change to this function.
 *
 * Returns { provider, action, command, logSafeCommand, interpret }.
 * Throws an Error whose message starts with the ASCII marker "ERROR:" for an
 * unsupported/unknown provider or missing required fields, rather than
 * silently building a wrong command.
 */
function buildVcsCommand(action, params) {
    const provider = params && params.provider;
    const impl = getVcsProvider(provider);
    if (!impl) {
        const known = listVcsAuthProviders().join(', ');
        throw new Error(`ERROR: VCSModule: unsupported VCS provider "${provider}" -- known providers: ${known}.`);
    }
    const builder = impl.builders && impl.builders[action];
    if (!builder) {
        throw new Error(`ERROR: VCSModule: provider "${provider}" does not yet implement action "${action}".`);
    }
    return builder(params);
}

/**
 * Fallback PR description cap for a provider whose descriptor declares no
 * `descriptionMaxLength` (see getProviderTextLimits below). Every hosted
 * provider declares its own limit, so this is a backstop, not the cap a
 * sprint PR is built to: the body builder (pr-body.mjs buildSprintPrBody)
 * sizes the description to the provider's own limit and returns what does
 * not fit as overflow.
 * @type {number}
 */
export const PR_DESCRIPTION_MAX_LENGTH = 3500;

/**
 * Build a "raise a PR" command for the given provider.
 *
 * Enforces the PROVIDER's description limit (its descriptor's
 * descriptionMaxLength; PR_DESCRIPTION_MAX_LENGTH when it declares none) on
 * `params.body` DETERMINISTICALLY, as a backstop for a body that was not
 * built to that limit, so a PR can always be raised. The backstop never cuts
 * an engine-written hidden block at the end of the body (the sprint body's
 * run-history marker block): the text before it is shortened instead (see
 * capDescriptionPreservingHiddenTail).
 *
 * This module stays pure (no I/O, no logging of its own -- see the header
 * doc): a truncation is reported back to the caller as the returned
 * `descriptionTruncated` field ({ originalLength, maxLength }, or `null` when
 * no truncation occurred) so the caller (vcs-auth.mjs raiseVcsPrForMember) can
 * log/emit the warning through its own logging convention.
 */
export function buildCreatePrCommand(params) {
    return buildCappedBodyCommand('create-pull-request', params);
}

/**
 * Shortens `body` to at most `max` characters WITHOUT cutting the hidden
 * HTML comment blocks it ends with (the sprint PR body's run-history marker
 * block, which the next run parses back, and the fleet block's closing
 * marker after it -- consecutive trailing blocks are one tail): the text before that block is
 * shortened instead. A body that does not end with such a block is cut to
 * its first `max` characters. Throws an ERROR when the trailing block alone
 * does not fit -- an assertion, never a cut through the block. Pure.
 * @param {string} body
 * @param {number} max
 * @returns {string}
 */
export function capDescriptionPreservingHiddenTail(body, max) {
    const text = String(body ?? '');
    if (text.length <= max) return text;
    const trimmed = text.replace(/\s+$/, '');
    const open = trimmed.endsWith('-->') ? trimmed.lastIndexOf('<!--') : -1;
    if (open < 0) return text.slice(0, max);
    const lineStart = text.lastIndexOf('\n', open);
    let tailStart = lineStart >= 0 ? lineStart : open;
    // A run of hidden blocks at the end (the sprint body's run-history block
    // followed by the fleet block's closing marker) is one tail.
    for (;;) {
        const head = text.slice(0, tailStart).replace(/\s+$/, '');
        if (!head.endsWith('-->')) break;
        const prevOpen = head.lastIndexOf('<!--');
        if (prevOpen < 0) break;
        const prevLine = text.lastIndexOf('\n', prevOpen);
        tailStart = prevLine >= 0 ? prevLine : prevOpen;
    }
    const tail = text.slice(tailStart);
    if (tail.length > max) {
        throw new Error(`ERROR: VCSModule: the PR description's trailing hidden block is ${tail.length} characters, over the ${max}-character description limit on its own -- refusing to cut it.`);
    }
    return text.slice(0, max - tail.length) + tail;
}

/** Shared description-limit enforcement for every action that sends a PR
 *  description (create-pull-request, update-pull-request). */
function buildCappedBodyCommand(action, params) {
    const { body, provider } = params || {};
    let effectiveBody = body;
    let descriptionTruncated = null;
    const declared = getVcsProvider(provider) ? getProviderTextLimits(provider).descriptionMaxLength : null;
    const maxLength = declared ?? PR_DESCRIPTION_MAX_LENGTH;
    if (typeof body === 'string' && body.length > maxLength) {
        descriptionTruncated = { originalLength: body.length, maxLength };
        effectiveBody = capDescriptionPreservingHiddenTail(body, maxLength);
    }
    const built = buildVcsCommand(action, { ...params, body: effectiveBody });
    return descriptionTruncated ? { ...built, descriptionTruncated } : { ...built, descriptionTruncated: null };
}

/**
 * Build a "find the open PR for head -> base" command for the given provider.
 * The returned object carries `mapResponse(body)` -> [{ id, title, body, url }]
 * so a caller reads the provider's list dialect without knowing it. A
 * provider with no such builder fails with the same typed "ERROR: ... does
 * not yet implement action" as every other missing action.
 */
export function buildFindPrCommand(params) {
    return buildVcsCommand('find-pull-request', params);
}

/**
 * Build a "read one PR by id" command (`params.pull_request_id`). OPTIONAL
 * per provider: only a provider whose find (list) response does not carry
 * the full description declares it (Azure DevOps truncates list
 * descriptions; GitHub and Bitbucket list responses carry the full body).
 * `mapResponse(body)` -> { id, title, body, url }. Check
 * providerImplementsAction(provider, 'get-pull-request') before calling.
 */
export function buildGetPrCommand(params) {
    return buildVcsCommand('get-pull-request', params);
}

/** Whether `provider`'s descriptor declares a builder for `action`. */
export function providerImplementsAction(provider, action) {
    const impl = getVcsProvider(provider);
    return !!(impl && impl.builders && typeof impl.builders[action] === 'function');
}

/**
 * Build an "update an existing PR's title/description" command for the given
 * provider (`params.pull_request_id` from buildFindPrCommand's mapping). Same
 * deterministic per-provider description cap (never cutting the trailing
 * hidden block) and `descriptionTruncated` report as buildCreatePrCommand.
 */
export function buildUpdatePrCommand(params) {
    return buildCappedBodyCommand('update-pull-request', params);
}

// ---------------------------------------------------------------------------
// Provider resolution (apra-fleet-647.1.2.1; refolded onto the registry
// apra-fleet-647.1.5.1)
// ---------------------------------------------------------------------------
//
// Each provider owns its OWN default auth-mode vocabulary (GitHub: App vs.
// PAT; Bitbucket/Azure DevOps have no such axis -- they always authenticate
// via their own single token field) so a caller (runner.js) never has to
// hardcode a provider-specific mode literal alongside the provider name.
// `null` means "this provider has no separate auth-mode choice at
// provision_vcs_auth call time". That per-provider default now lives as the
// `defaultAuthMode` field on the provider's OWN descriptor (see
// ./vcs-providers/github.mjs, ./vcs-providers/bitbucket.mjs,
// ./vcs-providers/azure-devops.mjs) rather than in a second provider-name-
// keyed table here.
//
// GitHub defaults to 'github-app' (never 'pat') because that is the mode
// runner.js has always hardcoded -- resolveProvider() must reproduce that
// exact behavior for every already-github-provisioned member, not merely a
// plausible one (apra-fleet-647.1.2.1 AC: "Existing GitHub members behave
// exactly as before").

/**
 * Resolve `member`'s persisted VCS provider (and that provider's own default
 * auth mode) from the fleet member registry, via the injected `fleetApi`'s
 * `memberDetail()` (member_detail, the only MCP surface that currently
 * exposes Agent.vcsProvider -- src/tools/member-detail.ts). NO default, NO
 * guessing: an absent or unrecognized vcsProvider is a typed "ERROR:"
 * failure naming the member and the known providers, never a silent GitHub
 * assumption (apra-fleet-647.1.2's whole point).
 *
 * The known-provider vocabulary is listVcsAuthProviders() -- every registered
 * vcs-providers/ descriptor that declares its own `defaultAuthMode` (this
 * module's single manifest of member-facing VCS auth backends it is aware of
 * at all; see ./vcs-providers/index.mjs's isAuthBackend()) -- so a provider
 * added there is automatically recognized here too, no second list to keep
 * in sync.
 *
 * @param {string} member
 * @param {{ fleetApi: { memberDetail: (opts: { member_name: string, format?: string }) => Promise<any> } }} opts
 * @returns {Promise<{ provider: string, authMode: string|null }>}
 */
/**
 * The `code` resolveProvider() stamps on the ONE failure that means "this
 * member simply has no usable registered VCS provider" -- as opposed to a
 * member_detail RPC failure, an unresolvable member name, or a malformed
 * response, all of which resolveProvider() also throws for.
 *
 * A caller that wants to self-heal ONLY that case (runner.js's dispatch-time
 * VCS-provider fallback) must be able to tell them apart: applying a
 * git-remote-derived guess after a network blip would paper over a real
 * failure with a possibly-wrong provider. Matching on the message text would
 * make that wording load-bearing, so the signal is a stable property instead.
 * @type {string}
 */
export const VCS_NO_REGISTERED_PROVIDER = 'VCS_NO_REGISTERED_PROVIDER';

export async function resolveProvider(member, { fleetApi } = {}) {
    if (!fleetApi || typeof fleetApi.memberDetail !== 'function') {
        throw new Error(`ERROR: VCSModule: resolveProvider requires an injected fleetApi.memberDetail() -- cannot resolve a VCS provider for member '${member}' without one.`);
    }
    const known = listVcsAuthProviders();

    let res;
    try {
        res = await fleetApi.memberDetail({ member_name: member, format: 'json' });
    } catch (err) {
        throw new Error(`ERROR: VCSModule: resolveProvider could not read the member registry for member '${member}': ${err && err.message ? err.message : err}`);
    }
    const text = typeof res === 'string'
        ? res
        : (res && Array.isArray(res.content) && res.content[0] && typeof res.content[0].text === 'string')
            ? res.content[0].text
            : '';

    let parsed = null;
    try {
        parsed = JSON.parse(text);
    } catch {
        // member_detail returns a plain (non-JSON) string when the member
        // itself cannot be resolved (see resolveMember in
        // src/utils/resolve-member.ts) -- surface that text as-is rather
        // than a generic parse-error message, since it already names the
        // problem (e.g. "no member found matching ...").
        throw new Error(`ERROR: VCSModule: resolveProvider could not resolve member '${member}' from the registry: ${text || '(empty member_detail response)'}`);
    }

    const provider = parsed && typeof parsed.vcsProvider === 'string' ? parsed.vcsProvider : null;
    if (!provider || !known.includes(provider)) {
        // shell-guard-allow: nested backtick template (${provider ? `"${provider}"` : ...}) is JS interpolation resolved before this Error is thrown, never dispatched as a command string -- shell-command-guard's segment tracker mis-classifies the nested backtick as surviving expansion.
        const err = new Error(`ERROR: VCSModule: resolveProvider: member '${member}' has no registered VCS provider (vcsProvider: ${provider ? `"${provider}"` : '(absent)'}) -- known providers: ${known.join(', ')}. Provision one via provision_vcs_auth with an explicit 'provider' before relying on resolveProvider.`);
        // See VCS_NO_REGISTERED_PROVIDER above: this is the only failure a
        // caller may self-heal from, so it is the only one that carries a code.
        err.code = VCS_NO_REGISTERED_PROVIDER;
        throw err;
    }

    const impl = getVcsProvider(provider);
    return { provider, authMode: impl && Object.prototype.hasOwnProperty.call(impl, 'defaultAuthMode') ? impl.defaultAuthMode : null };
}

/** Build a "comment on abort" command for the given provider. */
export function buildCommentCommand(params) {
    return buildVcsCommand('comment', params);
}

/**
 * PR comment list / update / delete (the overflow-comment upsert path).
 * `params.pull_request_id` names the PR. The list command's
 * `mapResponse(body)` yields [{ id, body, ref }] in the provider's own order;
 * update/delete take one of those `ref`s back as `params.comment_ref`.
 * update-comment (like comment) sends its body from a staged file and needs
 * `params.payload_path`; a provider without the action fails with the typed
 * "ERROR: ... does not yet implement action" like every other action.
 */
export function buildListCommentsCommand(params) {
    return buildVcsCommand('list-comments', params);
}

/** See buildListCommentsCommand. An empty `body` is allowed (emptying a comment). */
export function buildUpdateCommentCommand(params) {
    return buildVcsCommand('update-comment', params);
}

/** See buildListCommentsCommand. */
export function buildDeleteCommentCommand(params) {
    return buildVcsCommand('delete-comment', params);
}

/**
 * The text limits `provider` declares on its descriptor:
 * { descriptionMaxLength, commentMaxLength } (each a positive integer, or
 * null when the provider declares none -- a classification-only provider).
 * Throws the typed ERROR for an unknown provider, like buildVcsCommand().
 * @param {string} provider
 * @returns {{ descriptionMaxLength: number|null, commentMaxLength: number|null }}
 */
export function getProviderTextLimits(provider) {
    const impl = getVcsProvider(provider);
    if (!impl) {
        throw new Error(`ERROR: VCSModule: unsupported VCS provider "${provider}" -- known providers: ${listVcsAuthProviders().join(', ')}.`);
    }
    return {
        descriptionMaxLength: Number.isInteger(impl.descriptionMaxLength) ? impl.descriptionMaxLength : null,
        commentMaxLength: Number.isInteger(impl.commentMaxLength) ? impl.commentMaxLength : null,
    };
}

/** A comment link is used only when it is a plain https URL (no spaces,
 *  quotes, brackets or braces) of sane length, so it is safe inside a
 *  markdown link target and can never spell a credential placeholder. */
const SAFE_COMMENT_URL_RE = /^https:\/\/[^\s()<>[\]{}"'`\\]+$/;
export const COMMENT_URL_MAX_LENGTH = 300;

/**
 * The browser link of one PR comment, through the provider descriptor's
 * optional commentWebUrl hook: `response` is the comment create/update
 * response or a list-comments item, `ref` its comment_ref, `prUrl` the PR's
 * web URL. Returns null when the provider has no hook, the hook throws or
 * answers nothing usable (see SAFE_COMMENT_URL_RE). Never throws.
 * @param {string} provider
 * @param {{ response?: unknown, ref?: unknown, prUrl?: string|null }} opts
 * @returns {string|null}
 */
export function commentWebUrlFor(provider, { response = null, ref = null, prUrl = null } = {}) {
    let url = null;
    try {
        const impl = getVcsProvider(provider);
        if (!impl || typeof impl.commentWebUrl !== 'function') return null;
        url = impl.commentWebUrl({ response, ref, prUrl: typeof prUrl === 'string' ? prUrl : null });
    } catch {
        return null;
    }
    return typeof url === 'string' && url.length <= COMMENT_URL_MAX_LENGTH && SAFE_COMMENT_URL_RE.test(url) ? url : null;
}

// ---------------------------------------------------------------------------
// Failure classification (apra-fleet-647.1.3.1)
// ---------------------------------------------------------------------------
//
// classifyFailure() is the ONE place VCS stderr is ever parsed. No other file
// may carry a regex over a git/dolt/provider error string: add a pattern to a
// provider file under ./vcs-providers/ instead. Downstream code branches on
// the neutral `kind` ALONE -- never on `providerCode`, never on `raw`.
//
// TAXONOMY (the neutral vocabulary; canonical definitions in errors.mjs
// VCS_FAILURE_KINDS)
//
//   kind                   | retryable | meaning                                  | remediation
//   -----------------------+-----------+------------------------------------------+---------------------------
//   AUTH_EXPIRED           | false     | credential missing/stale/invalid         | re-provision, then retry
//   AUTH_DENIED            | false     | identity refused; lacks access           | operator grants access
//   DIVERGED               | false     | non-FF / unmerged / conflicted           | never auto-resolve
//   MERGE_CONFLICT         | false     | (dolt) pull merge aborted on conflicts   | as DIVERGED; launch tries flatten recovery
//   TRANSIENT              | true      | network / server / lock blip             | retry, bounded
//   NO_REMOTE              | false     | no remote configured; nothing to sync    | none; benign no-op
//   UNSUPPORTED_OPERATION  | false     | action not implemented for this provider | fix the call/config
//   MISSING_TOOL           | false     | the binary is not installed / not on PATH| install it / fix PATH
//   UNKNOWN                | false     | unrecognized -- must surface, not guess  | operator triage
//
// `retryable` is true ONLY for TRANSIENT, and means "safe to re-run the same
// command with NO remediation first". AUTH_EXPIRED is therefore false even
// though the self-heal path retries once -- that retry follows remediation.
//
// PRECEDENCE. Kinds are checked in KIND_PRECEDENCE order and the first match
// wins, so a stderr carrying several signals gets the most dangerous reading:
// DIVERGED before AUTH before TRANSIENT is exactly runner.js's
// classifyGitFailure ordering -- a diverged state must never be misread as a
// retryable blip because its message happens to contain a lock or credential
// word, and an auth failure must never be blindly retried. NO_REMOTE and
// UNSUPPORTED_OPERATION come last because their texts are the narrowest and
// the least dangerous to under-match. A provider may override the order with
// its own `precedence` array (dolt's classifier, for example, promotes
// no-remote to first) without any change here.
//
// PERMISSION SCOPE (a REFINEMENT of AUTH_DENIED, not a new kind). A provider
// may declare `permissionScope.rules` for the texts that mean "the identity
// was understood and the PRINCIPAL lacks the granted permission" (see
// ./vcs-providers/index.mjs's descriptor contract and ./vcs-providers/
// github.mjs's workflow-file refusal). Those rules are checked BEFORE the
// precedence loop and their match is the verdict outright -- because such a
// refusal typically arrives wrapped in the host's generic rejection tail,
// which a higher-precedence kind (DIVERGED) already claims. The match also
// travels on the result as `permissionScope: true`, which is what lets the
// self-heal gate (git-topology.mjs's runGitStep) tell "re-minting cannot
// possibly help" apart from every other AUTH_DENIED, WITHOUT re-reading
// stderr at the call site.

// MISSING TOOL (GitHub #616). Provider-agnostic shell/spawn wording for "a
// binary could not be found on this member". It is decided BEFORE the
// permission-scope and provider rules, but ONLY when the binary the wording
// names is the binary the failing step itself ran (`opts.tool`, see
// commandBinary). A member's shell profile routinely prints unrelated "not
// found" noise (`.bashrc: line 12: pyenv: command not found`, PowerShell
// "conda : The term 'conda' is not recognized ...", a git hook's `npx: command
// not found`, a server-side `git-receive-pack: command not found`) ahead of
// the real failure; that noise must never outrank the real classification
// (a diverged pull, an auth refusal, a lock). Unnamed signals (exit code 127,
// the generic "is not recognized" tails) count only when the step's binary is
// known and the text names no other binary. Without step context the named
// binary must be one of the sync tools (DEFAULT_MISSING_TOOL_TARGETS).
// Windows (PowerShell, cmd.exe) and POSIX (bash, zsh, dash/sh) wordings are
// covered, plus exit code 127 and Node's spawn ENOENT.
const MISSING_TOOL_NAMED_RULES = Object.freeze([
    // PowerShell: "bd : The term 'bd' is not recognized as the name of a cmdlet, function, ..."
    /The term '([^']+)' is not recognized as the name of a cmdlet/i,
    // cmd.exe: "'bd' is not recognized as an internal or external command,"
    /'([^']+)' is not recognized as an internal or external command/i,
    // zsh: "zsh: command not found: bd" (checked before the bash form so the
    // "zsh:" prefix is never read as the tool)
    /command not found: ([^\s'"]+)/i,
    // bash: "bash: bd: command not found", "bash: line 1: bd: command not found"
    /([^\s:'"]+): command not found/i,
    // dash/sh: "sh: 1: bd: not found"
    /(?:^|\n|\s)(?:\/bin\/)?(?:sh|dash|bash): (?:line )?\d+: ([^\s:'"]+): not found/i,
    // Node child_process: "spawn bd ENOENT"
    /spawn ([^\s'"]+) ENOENT/,
]);
const MISSING_TOOL_UNNAMED_RULES = Object.freeze([
    /is not recognized as (?:the )?name of a cmdlet/i,
    /is not recognized as an internal or external command/i,
    // The shell's own "not found" exit status, as the fleet transport reports it.
    /\bexit (?:code|status) 127\b/i,
]);

/** The sync binaries a context-free classification may report as missing. */
const DEFAULT_MISSING_TOOL_TARGETS = Object.freeze(['bd', 'dolt', 'git']);

/** Bare, lower-case binary name: no directory, no Windows executable suffix. */
function normalizeToolName(name) {
    const base = String(name || '').trim().replace(/^["']|["']$/g, '').split(/[\\/]/).pop() || '';
    return base.replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase();
}

/**
 * Detects a missing-binary failure OF THE STEP'S OWN BINARY. Returns
 * `{ tool }` or null (not a missing-tool failure for this step -- the
 * normal classification rules decide).
 * @param {string} raw
 * @param {{ exitCode?: number|null, tool?: string|null }} [ctx]
 * @returns {{ tool: string }|null}
 */
function detectMissingTool(raw, ctx = {}) {
    const stepTool = ctx.tool ? normalizeToolName(ctx.tool) : '';
    const targets = stepTool ? [stepTool] : DEFAULT_MISSING_TOOL_TARGETS;
    const named = [];
    for (const rule of MISSING_TOOL_NAMED_RULES) {
        // A fresh global copy per call keeps the module-level rules stateless.
        for (const m of raw.matchAll(new RegExp(rule.source, `${rule.flags}g`))) {
            if (m[1]) named.push(normalizeToolName(m[1]));
        }
    }
    const hit = named.find((n) => targets.includes(n));
    if (hit) return { tool: hit };
    const unnamed = ctx.exitCode === 127 || MISSING_TOOL_UNNAMED_RULES.some((re) => re.test(raw));
    if (stepTool && unnamed && named.length === 0) return { tool: stepTool };
    return null;
}

/**
 * The binary a command string invokes (its first whitespace-separated token,
 * quotes stripped) -- the fallback name for a MISSING_TOOL failure whose
 * wording names no binary (e.g. a bare exit code 127).
 * @param {string} cmd
 * @returns {string}
 */
export function commandBinary(cmd) {
    const first = String(cmd || '').trim().split(/\s+/)[0] || '';
    return first.replace(/^["']|["']$/g, '') || '(unknown command)';
}

const KIND_PRECEDENCE = Object.freeze([
    VCS_FAILURE_KINDS.DIVERGED,
    VCS_FAILURE_KINDS.AUTH_EXPIRED,
    VCS_FAILURE_KINDS.AUTH_DENIED,
    VCS_FAILURE_KINDS.TRANSIENT,
    VCS_FAILURE_KINDS.NO_REMOTE,
    VCS_FAILURE_KINDS.UNSUPPORTED_OPERATION,
]);

/**
 * Classify a failed VCS command's raw stderr/stdout into the neutral taxonomy.
 *
 * PURE: no I/O, no clock, no randomness, no module-level mutable state, and no
 * global (/g) regexes -- calling it twice with the same input always returns a
 * deeply-equal result.
 *
 * NON-THROWING, including for an unknown/absent provider, which falls back to
 * the default provider's chain. This is a DELIBERATE asymmetry with
 * buildVcsCommand() above, which DOES throw "ERROR:" on an unsupported
 * provider: building a wrong command silently would corrupt a repo, whereas a
 * classifier that throws would convert a recoverable sync failure into a crash
 * -- and would do it precisely when something is already going wrong. An
 * unmatched stderr returns UNKNOWN, which is never retried and never
 * self-healed, so a mis-fallback degrades to "surface it", not to a guess.
 *
 * @param {string} rawStderr - the raw stderr/stdout of the failed command
 * @param {{ provider?: string, exitCode?: number|null, tool?: string|null }} [opts] - provider selects the rule chain; tool is the binary the failing step ran (see detectMissingTool -- MISSING_TOOL is only reported for that binary);
 *   defaults to DEFAULT_VCS_PROVIDER ('github'), which reproduces runner.js's
 *   full auth pattern set exactly.
 * @returns {{ kind: string, providerCode: string|null, retryable: boolean, permissionScope: boolean, operatorReferral: string|null, missingTool: string|null, raw: string }}
 *   `missingTool` is the binary name a MISSING_TOOL failure names (null when the wording names none, and for every other kind).
 *   `kind` is the ONLY field control flow may branch on, with ONE declared
 *   exception: `permissionScope` (see below), which is a REFINEMENT of
 *   AUTH_DENIED, not a parallel vocabulary. `providerCode` is the
 *   provider-specific token (e.g. an HTTP status, or an Azure DevOps
 *   'TF401019') carried as a DIAGNOSTIC detail. `permissionScope` is true when
 *   a provider's `permissionScope.rules` matched: the identity was understood
 *   and the PRINCIPAL lacks the granted permission, so re-minting the same
 *   credential cannot help and the caller must NOT self-heal or retry.
 *   `operatorReferral` is the provider's own operator-facing remedy text for
 *   that case (null otherwise), so a shared caller can surface WHICH resource
 *   and WHICH missing permission without carrying a vendor wording itself.
 *   `raw` is the input, normalized to a string, so a caller can log the
 *   evidence behind the verdict.
 */
export function classifyFailure(rawStderr, opts = {}) {
    const raw = String(rawStderr == null ? '' : rawStderr);
    const providerName = (opts && opts.provider) || DEFAULT_VCS_PROVIDER;
    const chain = resolveVcsProviderChain(providerName);

    // MISSING TOOL first, ahead of permission-scope and provider rules (see
    // MISSING_TOOL_RULES above).
    const missing = detectMissingTool(raw, { exitCode: opts && opts.exitCode, tool: opts && opts.tool });
    if (missing) {
        return {
            kind: VCS_FAILURE_KINDS.MISSING_TOOL, providerCode: null, retryable: false,
            permissionScope: false, operatorReferral: null, missingTool: missing.tool, raw,
        };
    }

    // PERMISSION-SCOPE RULES ARE CHECKED FIRST, ahead of KIND_PRECEDENCE.
    //
    // A host's permission refusal almost always arrives wrapped in that host's
    // GENERIC rejection tail -- for git, "error: failed to push some refs to
    // ...", which is emitted for EVERY rejected push and which GenericGitVCS
    // matches as DIVERGED, the highest-precedence kind. Running the normal
    // precedence loop first would therefore read a permission refusal as a
    // divergence and send the caller into a doomed pull --rebase. The
    // alternative -- reordering the provider's whole `precedence` array to put
    // AUTH_DENIED first -- would silently re-read every OTHER ambiguous text
    // for that provider too (a publickey refusal that also mentions a
    // non-fast-forward, a GitLab "Access denied" that also carries git's
    // generic "Authentication failed" tail), which is exactly the kind of
    // collateral verdict change this taxonomy exists to prevent. So the
    // override is per-RULE and opt-in per provider, not per provider-wide
    // ordering. Most-derived provider first, same as the precedence loop.
    let permissionScope = false;
    let operatorReferral = null;
    for (const provider of chain) {
        const scope = provider.permissionScope;
        if (!scope || !Array.isArray(scope.rules)) continue;
        if (!scope.rules.some((re) => re.test(raw))) continue;
        permissionScope = true;
        if (typeof scope.describe === 'function') {
            const described = scope.describe(raw);
            operatorReferral = typeof described === 'string' && described.trim() ? described : null;
        }
        break;
    }

    const precedence = chain.find((p) => Array.isArray(p.precedence))?.precedence || KIND_PRECEDENCE;

    // A permission-scope match IS the verdict: identity understood, principal
    // refused (errors.mjs's AUTH_DENIED, word for word). The precedence loop
    // is skipped entirely in that case -- running it could only re-read the
    // host's generic rejection tail as something else.
    let kind = VCS_FAILURE_KINDS.AUTH_DENIED;
    if (!permissionScope) {
        kind = VCS_FAILURE_KINDS.UNKNOWN;
        outer:
        for (const candidate of precedence) {
            // Most-derived provider first within each kind, so a provider can
            // sharpen a base verdict without editing the base.
            for (const provider of chain) {
                const patterns = (provider.rules && provider.rules[candidate]) || [];
                for (const re of patterns) {
                    if (re.test(raw)) {
                        kind = candidate;
                        break outer;
                    }
                }
            }
        }
    }

    let providerCode = null;
    for (const provider of chain) {
        if (typeof provider.extractProviderCode === 'function') {
            providerCode = provider.extractProviderCode(raw) ?? null;
            if (providerCode !== null) break;
        }
    }

    return { kind, providerCode, retryable: VCS_RETRYABLE_KINDS.has(kind), permissionScope, operatorReferral, missingTool: null, raw };
}

/**
 * Adapter from the neutral taxonomy to runner.js's legacy git verdict
 * vocabulary, so apra-fleet-647.1.3.2 can delete GIT_*_PATTERNS and delegate
 * classifyGitFailure() to classifyFailure() with NO verdict change.
 *
 * Both AUTH kinds collapse to 'auth' (today's classifier does not distinguish
 * them). NO_REMOTE and UNSUPPORTED_OPERATION collapse to 'unknown' because git
 * has no such verdict today and 'unknown' is what those texts classify as --
 * preserving parity, not inventing behavior.
 *
 * @param {string} kind - a VCS_FAILURE_KINDS member
 * @returns {'diverged'|'auth'|'transient'|'missing-tool'|'unknown'}
 */
export function toGitVerdict(kind) {
    switch (kind) {
        case VCS_FAILURE_KINDS.DIVERGED: return 'diverged';
        case VCS_FAILURE_KINDS.AUTH_EXPIRED:
        case VCS_FAILURE_KINDS.AUTH_DENIED: return 'auth';
        case VCS_FAILURE_KINDS.TRANSIENT: return 'transient';
        case VCS_FAILURE_KINDS.MISSING_TOOL: return 'missing-tool';
        default: return 'unknown';
    }
}

/**
 * Adapter from the neutral taxonomy to dolt-sync.mjs's legacy classifyDoltFailure
 * verdict vocabulary (apra-fleet-647.1.3.2), so classifyDoltFailure can delegate
 * to classifyFailure(raw, { provider: 'dolt' }) with NO verdict change. The
 * companion of toGitVerdict() above -- same collapsing rules, but preserves the
 * three dolt-only benign/fatal kinds (NO_REMOTE, EMPTY_REMOTE,
 * REMOTE_UNREACHABLE) that git has no equivalent of, instead of folding them
 * into 'unknown'.
 *
 * Both AUTH kinds collapse to 'auth' -- classifyDoltFailure has never
 * distinguished them (DoltVCS's own AUTH_EXPIRED table already carries every
 * dolt auth literal, including the publickey-refusal one; see dolt.mjs).
 *
 * @param {string} kind - a VCS_FAILURE_KINDS member
 * @returns {'no-remote'|'empty-remote'|'remote-unreachable'|'unrelated-history'|'auth'|'diverged'|'transient'|'missing-tool'|'unknown'}
 */
export function toDoltVerdict(kind) {
    switch (kind) {
        case VCS_FAILURE_KINDS.NO_REMOTE: return 'no-remote';
        case VCS_FAILURE_KINDS.EMPTY_REMOTE: return 'empty-remote';
        case VCS_FAILURE_KINDS.REMOTE_UNREACHABLE: return 'remote-unreachable';
        case VCS_FAILURE_KINDS.UNRELATED_HISTORY: return 'unrelated-history';
        // MERGE_CONFLICT is a refinement of DIVERGED: same verdict, so every
        // 'diverged' route (push reconcile, settle, classifySyncError) is
        // unchanged. Only the launch/member-setup D-pull reads the kind.
        case VCS_FAILURE_KINDS.DIVERGED:
        case VCS_FAILURE_KINDS.MERGE_CONFLICT: return 'diverged';
        case VCS_FAILURE_KINDS.AUTH_EXPIRED:
        case VCS_FAILURE_KINDS.AUTH_DENIED: return 'auth';
        case VCS_FAILURE_KINDS.TRANSIENT: return 'transient';
        case VCS_FAILURE_KINDS.MISSING_TOOL: return 'missing-tool';
        default: return 'unknown';
    }
}

// ---------------------------------------------------------------------------
// capabilities(remoteUrl) (apra-fleet-647.1.4.1)
// ---------------------------------------------------------------------------
//
// The ONE place a git remote URL is parsed into a host and classified for PR
// capability -- replaces runner.js's isHostedGithubRemote(), whose regex
// hardcoded 'github.com' literally and treated every other host (Azure
// DevOps, GitLab, GitHub Enterprise, ...) as "non-hosted" by default. Here
// the URL is parsed into a bare host and the decision is delegated to
// whichever registered provider's matchesHost() claims it (see
// resolveVcsProviderForHost() in ./vcs-providers/index.mjs) -- so a provider
// added later (e.g. a real Azure DevOps/GitLab implementation) gains
// capability recognition for free, with zero change here.

/**
 * Parse a git remote URL into its scheme and bare lowercase host, or null for
 * anything unresolvable (missing/empty/malformed). Accepts the three shapes
 * runner.js's PR-gate call sites can see:
 *   - a normal URL with a scheme:    https://[user@]host/owner/repo(.git)
 *                                     ssh://[user@]host/owner/repo
 *                                     file:///path/to/bare.git
 *   - scp-like SSH shorthand with NO scheme: user@host:owner/repo(.git)
 * @param {unknown} remoteUrl
 * @returns {{ scheme: string, host: string|null } | null}
 */
function parseRemote(remoteUrl) {
    const url = String(remoteUrl ?? '').trim();
    if (!url) return null;

    // scp-like shorthand (e.g. git@github.com:owner/repo.git) has no
    // `scheme://` prefix at all, which `new URL()` cannot parse -- detect and
    // extract the host directly. Guarded by the scheme-prefix test so an
    // actual `ssh://user@host/...` URL (which DOES have a scheme) falls
    // through to the URL branch below instead.
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
        const scpMatch = /^[^@\s/]+@([^:\s/]+):/.exec(url);
        if (scpMatch) return { scheme: 'ssh', host: scpMatch[1].toLowerCase() };
        return null;
    }

    let parsed;
    try {
        parsed = new URL(url);
    } catch {
        return null;
    }
    const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
    if (scheme === 'file') return { scheme: 'file', host: null };
    const host = parsed.hostname ? parsed.hostname.toLowerCase() : null;
    if (!host) return null;
    return { scheme, host };
}

/**
 * Answer what a git 'origin' remote supports, dispatched through the
 * resolved provider implementation -- NOT a literal host list. Used by
 * runner.js's Publish-PR non-hosted-remote gate and finalizeAbort's
 * abort-PR gate; both replace their former isHostedGithubRemote() call with
 * this.
 *
 * Behavior preserved from isHostedGithubRemote() (apra-fleet-647.1.4 AC):
 *   - a `file://` remote:                  hasRemote:true, canOpenPullRequest:false
 *   - missing/empty/unresolvable URL:      hasRemote:false, canOpenPullRequest:false (fails closed)
 *   - a `github.com` remote (any of the 3 URL shapes isHostedGithubRemote
 *     recognized): canOpenPullRequest:true, same as before.
 * NEW behavior (the whole point of apra-fleet-647.1.4): a GitHub Enterprise
 * host, or any other resolvable host, is classified by asking its provider
 * rather than being bucketed into "non-hosted" purely for not being
 * literally 'github.com'.
 *
 * @param {unknown} remoteUrl
 * @returns {{ hasRemote: boolean, canOpenPullRequest: boolean, host: string|null }}
 */
export function capabilities(remoteUrl) {
    const parsed = parseRemote(remoteUrl);
    if (!parsed) return { hasRemote: false, canOpenPullRequest: false, host: null };
    if (parsed.scheme === 'file') return { hasRemote: true, canOpenPullRequest: false, host: null };

    const provider = resolveVcsProviderForHost(parsed.host);
    const providerCaps = (provider && typeof provider.capabilitiesForHost === 'function')
        ? provider.capabilitiesForHost(parsed.host)
        : { canOpenPullRequest: false };
    return { hasRemote: true, canOpenPullRequest: !!providerCaps.canOpenPullRequest, host: parsed.host };
}

/**
 * Resolve a git remote URL into the repository coordinates its OWN provider
 * defines, by dispatching to that provider's optional parseRepoRef() hook
 * (apra-fleet-5co8.1.2). This is the shared half of the remote-URL axis: the
 * host is parsed here, the provider is chosen by the registry, and every
 * provider-specific rule -- which URL shapes are legal, what the coordinates
 * are called, what shape to tell the operator to use -- lives in the provider
 * file, so no caller (runner.js in particular) needs a provider conditional.
 *
 * Three outcomes, deliberately distinct so a caller can tell "not my business"
 * apart from "your remote is wrong":
 *   - null            no provider claims this host, or the claiming provider
 *                     has no parseRepoRef hook. The caller keeps its own
 *                     generic owner/repo parse -- behavior unchanged for
 *                     GitHub and every other provider.
 *   - { canonical, ref, provider }
 *                     the provider recognized the remote; `canonical` is its
 *                     display/identity key (e.g. org/project/repo for Azure
 *                     DevOps) and `ref` the full coordinate object.
 *   - { error }       the provider CLAIMS this host but does not recognize the
 *                     URL -- a malformed remote, not an unknown one. A typed
 *                     'ERROR: ' string naming the shape the provider expects
 *                     (its optional `repoRefHint`), for the caller to surface
 *                     as a preflight failure rather than proceeding with
 *                     half-parsed coordinates.
 *
 * @param {unknown} remoteUrl
 * @returns {{ canonical: string, ref: object, provider: string }|{ error: string }|null}
 */
export function parseProviderRepoRef(remoteUrl) {
    const url = String(remoteUrl ?? '').trim();
    const parsed = parseRemote(url);
    if (!parsed || !parsed.host) return null;

    const provider = resolveVcsProviderForHost(parsed.host);
    if (!provider || typeof provider.parseRepoRef !== 'function') return null;

    const ref = provider.parseRepoRef(url);
    if (ref && typeof ref.canonical === 'string' && ref.canonical) {
        return { canonical: ref.canonical, ref, provider: provider.name };
    }

    const hint = (typeof provider.repoRefHint === 'string' && provider.repoRefHint.trim())
        ? provider.repoRefHint.trim()
        : '(this provider documents no expected remote shape)';
    return {
        error: `ERROR: git remote '${url}' is claimed by VCS provider '${provider.name}' but is not a repository URL it recognizes; expected the shape ${hint}`,
    };
}

export const VCSModule = {
    buildCreatePrCommand,
    buildFindPrCommand,
    buildGetPrCommand,
    providerImplementsAction,
    buildUpdatePrCommand,
    parseProviderRepoRef,
    buildCommentCommand,
    buildListCommentsCommand,
    buildUpdateCommentCommand,
    buildDeleteCommentCommand,
    getProviderTextLimits,
    commentWebUrlFor,
    classifyFailure,
    toGitVerdict,
    toDoltVerdict,
    resolveProvider,
    capabilities,
    registerVcsProvider,
    unregisterVcsProvider,
    isKnownVcsProvider,
    listVcsProviders,
    listVcsAuthProviders,
    getVcsProvider,
    resolveVcsProviderForHost,
    resolveVcsAuthProviderForHost,
    isAuthBackend,
    VCS_NO_REGISTERED_PROVIDER,
    DEFAULT_VCS_PROVIDER,
    PR_DESCRIPTION_MAX_LENGTH,
};

export {
    VCS_FAILURE_KINDS,
    DEFAULT_VCS_PROVIDER,
    registerVcsProvider,
    unregisterVcsProvider,
    isKnownVcsProvider,
    listVcsProviders,
    listVcsAuthProviders,
    getVcsProvider,
    // apra-fleet-5oo: re-exported so runner.js can ask "which registered
    // provider claims this remote host?" without reaching past this module
    // into ./vcs-providers/index.mjs directly -- same seam every other
    // provider-registry helper above is reached through.
    resolveVcsProviderForHost,
    // apra-fleet-5oo review fix: the credential-provisioning sibling of the
    // above (anchored host matching, auth backends only), plus the predicate
    // that defines "auth backend" -- reached through this same seam rather
    // than runner.js reaching past it into ./vcs-providers/index.mjs.
    resolveVcsAuthProviderForHost,
    isAuthBackend,
    // VCS_NO_REGISTERED_PROVIDER is already exported at its `export const`
    // declaration above -- listing it again here is a duplicate-export error.
};

export default VCSModule;
