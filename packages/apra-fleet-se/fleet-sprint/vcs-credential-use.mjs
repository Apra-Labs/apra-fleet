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
    return String(url || '').replace(/\/\/[^/@\s]*@/, '//');
}
