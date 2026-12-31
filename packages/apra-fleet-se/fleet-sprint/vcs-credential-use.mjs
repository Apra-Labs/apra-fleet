// Which VCS credential a vcs_credential_exec call used, as one log-safe line.
//
// The sprint engine selects the credential for a direct-token call (Publish
// PR, the VCS preflight probe, the CI gate) by the repository URL it acts on;
// the fleet server resolves that URL to one of the member's credentials the
// same way git does, and reports what it chose in the result's
// structuredContent (credentialLabel, credentialScopeUrl,
// credentialMemberScoped, credentialExpiresAt, credentialFix). Never the
// token. An older server that reports none of these fields degrades to the
// label alone.
// ASCII only.

/**
 * @param {object|null|undefined} handoff  vcs_credential_exec structuredContent
 * @param {string|null} [fallbackLabel]   label to name when the result carries none
 * @param {number} [now]
 * @returns {string} e.g. "label 'orga' (scope https://dev.azure.com/orga, member-scoped, expires 2027-01-01T00:00:00Z)"
 */
export function describeCredentialUse(handoff, fallbackLabel = null, now = Date.now()) {
    const h = handoff && typeof handoff === 'object' ? handoff : {};
    const label = typeof h.credentialLabel === 'string' && h.credentialLabel ? h.credentialLabel : fallbackLabel;
    const parts = [];
    if (typeof h.credentialScopeUrl === 'string' && h.credentialScopeUrl) parts.push(`scope ${h.credentialScopeUrl}`);
    if (h.credentialMemberScoped === true) parts.push('member-scoped');
    else if (h.credentialMemberScoped === false) parts.push('machine-wide legacy helper');
    if (typeof h.credentialExpiresAt === 'string' && h.credentialExpiresAt) {
        const t = Date.parse(h.credentialExpiresAt);
        parts.push(Number.isFinite(t) && t <= now ? `EXPIRED ${h.credentialExpiresAt}` : `expires ${h.credentialExpiresAt}`);
    } else if (parts.length) {
        parts.push('no recorded expiry');
    }
    const name = label ? `label '${label}'` : 'the unlabelled credential';
    return parts.length ? `${name} (${parts.join(', ')})` : name;
}

/**
 * The provision_vcs_auth call the server named for the URL, as a " Fix: ..."
 * suffix, or '' when it named none.
 * @param {object|null|undefined} handoff
 * @returns {string}
 */
export function credentialFixSuffix(handoff) {
    const fix = handoff && typeof handoff.credentialFix === 'string' ? handoff.credentialFix : '';
    return fix ? ` Fix: ${fix}` : '';
}

/**
 * The URL the server resolved, without userinfo, or the caller's own URL with
 * any userinfo masked.
 * @param {object|null|undefined} handoff
 * @param {string} [url]
 * @returns {string}
 */
export function credentialUrlForLog(handoff, url = '') {
    if (handoff && typeof handoff.requestedUrl === 'string' && handoff.requestedUrl) return handoff.requestedUrl;
    // Everything up to the first '@' after the scheme is masked, even a
    // password holding an unencoded '/': over-masking an odd URL is safer
    // than printing part of a secret.
    return String(url || '').replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@\s]*@/i, (_m, scheme) => scheme);
}

// Reasons for which nothing was dispatched because the credential read failed.
const READ_FAILURE_REASONS = new Set(['credential_read_failed', 'credential_empty', 'username_empty']);

/**
 * vcs_credential_exec selected by `url` (the server resolves the member
 * credential git uses for it), else by `label`.
 *
 * Version skew: a fleet server that predates `url` drops the unknown key and
 * reads the UNLABELLED helper instead. Its result carries no
 * credentialResolvedBy field. When such a result is a credential-read
 * failure (nothing was dispatched), the call is repeated once with the
 * fallback label -- the provider-named label every caller used before URL
 * selection. The first such result also marks the client, so every later
 * call through it (including a PR auth self-heal retry) sends the label and a
 * new engine on an old server behaves as before after at most one call.
 *
 * @param {object} fleetApi
 * @param {{ member_name: string, url?: string, label?: string, command: string }} args
 * @returns {Promise<object>} the vcs_credential_exec result
 */
export async function vcsCredentialExecSelected(fleetApi, { member_name, url, label, command }) {
    if (!url || (label && serversWithoutUrl.has(fleetApi))) return fleetApi.vcsCredentialExec({ member_name, label, command });
    const res = await fleetApi.vcsCredentialExec({ member_name, url, command });
    const h = res && res.structuredContent;
    if (h && typeof h === 'object' && h.credentialResolvedBy === undefined) {
        // An older server: remember it, so every later call through this
        // client (including a PR auth self-heal retry) sends the label.
        serversWithoutUrl.add(fleetApi);
        if (label && h.ok === false && READ_FAILURE_REASONS.has(h.reason)) {
            return fleetApi.vcsCredentialExec({ member_name, label, command });
        }
    }
    return res;
}

// Fleet clients whose server answered a url-selected call without
// credentialResolvedBy (it predates url selection). Weak: a client that is
// dropped is forgotten.
const serversWithoutUrl = new WeakSet();
