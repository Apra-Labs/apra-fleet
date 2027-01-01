// Renewal of a member's git sign-in OUTSIDE the engine's sync steps: at the
// launch, at the first branch fetch, and on resume. A renewal overwrites the
// credential recorded under the provider's label, so here it runs only when
// the refused sign-in is certain to be one the fleet's GitHub App made. A
// token that a person deployed is never replaced.
// ASCII only.
import { ApraFleet } from '@apralabs/apra-fleet-client';
import { resultText } from './mcp-result.mjs';
import { createVcsAuthSelfHealCallback } from './vcs-auth.mjs';

const HOST = 'github.com';
const LABEL = 'github';

/** Is `url` plain https on github.com? No user or token in it: git would use that instead. */
function isPlainHttps(url) {
    try {
        const u = new URL(url);
        return u.protocol === 'https:' && u.host.toLowerCase() === HOST && !u.username && !u.password;
    } catch {
        return false;
    }
}

/** Is it the label a renewal writes, for all of github.com? */
function coversGithub({ label, scopeUrl }) {
    return label === LABEL && isPlainHttps(scopeUrl) && new URL(scopeUrl).pathname === '/';
}

/**
 * Why the member's refused sign-in is NOT certain to be the App's, or null
 * when it is. The record has no field that names the App. The certain sign is
 * a recorded expiry on a GitHub credential: the server records one for a
 * minted App token and never for a personal access token, except for one that
 * comes from a live secret, which the record names (liveSecret): a person set
 * that up, and the server renews it itself. When an App token
 * expires the server removes it and leaves a mark (expiredAppSignIns); the
 * mark counts only while no GitHub credential is recorded.
 * @param {string} originUrl
 * @param {object|null} record member_detail, parsed
 * @returns {string|null}
 */
export function whyNotAppSignIn(originUrl, record) {
    if (!isPlainHttps(originUrl)) return `origin is not a plain https address on ${HOST}`;
    if (!record || !Array.isArray(record.vcsCredentials)) return 'the fleet server did not report its credentials';
    const github = record.vcsCredentials.filter((c) => c && c.provider === 'github' && !c.removalPending);
    if (github.length === 0) {
        const marks = Array.isArray(record.expiredAppSignIns) ? record.expiredAppSignIns : [];
        return marks.some((m) => m && m.provider === 'github' && m.madeBy === 'github-app' && coversGithub(m))
            ? null
            : 'no GitHub credential is recorded for it';
    }
    if (github.some((c) => c.liveSecret)) return 'a recorded GitHub credential comes from a live secret that a person set up';
    if (!github.every((c) => c.memberScoped === true && !Number.isNaN(Date.parse(c.expiresAt)))) {
        return 'a recorded GitHub credential has no expiry or is an older shared one, so a person may have deployed it';
    }
    if (!github.some(coversGithub)) {
        return `no credential with label '${LABEL}' is recorded for all of ${HOST}`;
    }
    return null;
}

/**
 * The engine's self-heal for the places named above. It throws, and so leaves
 * the original failure as it is, unless the refused sign-in is the App's. It
 * never logs the gh CLI in: that login is one per OS user, a person may have
 * made it, and no record shows it.
 * @param {{ callTool: Function, command: Function, log?: Function }} opts
 * @returns {(info: { member: string }) => Promise<void>}
 */
export function createAppSignInRenewal({ callTool, command, log }) {
    const fleetApi = new ApraFleet({ callTool });
    const renew = createVcsAuthSelfHealCallback({
        callTool: (name, args) => callTool(name, name === 'provision_vcs_auth' ? { ...args, gh_login: false } : args),
        command, log,
    });
    return async (info) => {
        const { member } = info;
        const origin = await command('git remote get-url origin', { member_name: member, silent: true, failSoft: true });
        const originUrl = origin && origin.ok ? String(origin.output ?? '').trim() : '';
        let record = null;
        try {
            record = JSON.parse(resultText(await fleetApi.memberDetail({ member_name: member, format: 'json' })));
        } catch { /* unknown: not renewed */ }
        const why = whyNotAppSignIn(originUrl, record);
        if (why) throw new Error(`the sign-in is not known to be made by the GitHub App (${why}), so it is left as it is`);
        await renew(info);
    };
}
