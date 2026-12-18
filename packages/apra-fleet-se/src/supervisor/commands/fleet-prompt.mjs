// =============================================================================
// fleet-sprint supervisor -- LLM prompts for supervisor commands
// =============================================================================
//
// A supervisor command that needs a short LLM answer (generateSprintName)
// gets it the same way the sprint engine does: execute_prompt on a fleet
// member (fleet-members.mjs executeFleetPrompt). The supervisor's own backlog
// member has no LLM, so the member is configured explicitly:
//
//   --naming-member <name>   (or FLEET_SE_NAMING_MEMBER=<name>)  that member
//   --naming-member auto                                         the first
//       eligible member: local before remote, then by name
//   unset                                                        no LLM; the
//       commands use their default (no-LLM) strategy
//
// The dispatch runs with the naming member's own permissions in its work
// folder, and its fresh session becomes the member's stored resume session
// (fleet-members.mjs fleetPromptOptions lists what is and is not limited).
// So a DEDICATED, idle member with no permission grants is recommended over
// 'auto'.
//
// Eligible: registered, has an LLM (llmProvider is not 'none') with
// credentials (llm_auth is not 'none'), not offline,
// not reserved by a sprint (execute_prompt would refuse it anyway), and not
// one of the caller's excluded members (a launch excludes its own members).
// The tier is 'cheap' when the member serves it, else the cheapest it does.
// =============================================================================

export const NAMING_MEMBER_ENV = 'FLEET_SE_NAMING_MEMBER';
export const NAMING_MEMBER_AUTO = 'auto';

const TIER_ORDER = ['cheap', 'standard', 'premium'];

/**
 * The configured naming member: the flag, else the env var. '' / unset -> null.
 * @param {{ flag?: string, env?: Record<string, string|undefined> }} [opts]
 * @returns {string|null}
 */
export function resolveNamingMemberConfig({ flag, env = process.env } = {}) {
    const raw = flag !== undefined ? flag : env[NAMING_MEMBER_ENV];
    const v = typeof raw === 'string' ? raw.trim() : '';
    return v === '' ? null : v;
}

/** Why `m` cannot run a prompt, or null when it can. */
export function namingMemberIneligibility(m, excluded = new Set()) {
    if (!m || typeof m.name !== 'string') return 'not a member';
    if ((m.llmProvider ?? 'claude') === 'none') return 'has no LLM';
    if (m.llm_auth === 'offline') return 'is offline';
    if (m.llm_auth === 'none') return 'has no LLM credentials';
    if (m.reservedBy) return `is reserved by ${m.reservedBy}`;
    if (excluded.has(m.name)) return 'is a member of this launch';
    return null;
}

/** The cheapest tier `m` serves ('cheap' when modelTiers is null: every tier). */
export function cheapestTierOf(m) {
    const tiers = m && m.modelTiers && typeof m.modelTiers === 'object' ? m.modelTiers : null;
    if (!tiers) return 'cheap';
    return TIER_ORDER.find((t) => Object.prototype.hasOwnProperty.call(tiers, t)) ?? 'cheap';
}

/**
 * Picks the member for one prompt, or throws an Error naming why none can.
 * @param {Array<object>} members - list_members json members
 * @param {string} config - a member name, or 'auto'
 * @param {string[]} [excludeMembers]
 * @returns {object}
 */
export function pickNamingMember(members, config, excludeMembers = []) {
    const excluded = new Set(excludeMembers);
    const list = Array.isArray(members) ? members : [];
    if (config !== NAMING_MEMBER_AUTO) {
        const m = list.find((x) => x && x.name === config);
        if (!m) throw new Error(`naming member '${config}' is not registered`);
        const why = namingMemberIneligibility(m, excluded);
        if (why) throw new Error(`naming member '${config}' ${why}`);
        return m;
    }
    const eligible = list.filter((m) => namingMemberIneligibility(m, excluded) === null);
    eligible.sort((a, b) => ((a.type === 'local' ? 0 : 1) - (b.type === 'local' ? 0 : 1)) || String(a.name).localeCompare(String(b.name)));
    if (eligible.length === 0) throw new Error('no eligible LLM member (every member is LLM-less, offline, reserved or in this launch)');
    return eligible[0];
}

/**
 * Builds the runPrompt collaborator for supervisor commands, or null when no
 * naming member is configured.
 * @param {{
 *   config: string|null,
 *   listMembers: () => Promise<{ members: object[] }>,
 *   executePrompt: (opts: { member: string, prompt: string, model?: string, maxTotalS?: number, timeoutMs?: number, signal?: AbortSignal }) => Promise<{ ok: boolean, text?: string, error?: string }>,
 * }} deps
 * @returns {((req: { prompt: string, timeoutMs: number, signal?: AbortSignal, excludeMembers?: string[] }) => Promise<string>) | null}
 */
export function createFleetPromptRunner({ config, listMembers, executePrompt }) {
    if (!config) return null;
    if (typeof listMembers !== 'function' || typeof executePrompt !== 'function') {
        throw new TypeError('createFleetPromptRunner requires listMembers() and executePrompt()');
    }
    return async function runPrompt({ prompt, timeoutMs, signal, excludeMembers = [] }) {
        const listed = await listMembers();
        const member = pickNamingMember(listed && listed.members, config, excludeMembers);
        // The server-side ceiling sits under the client timeout, so the
        // member's job ends on its own when the caller gives up.
        const maxTotalS = Math.max(5, Math.floor((timeoutMs ?? 30_000) / 1000) - 5);
        const res = await executePrompt({ member: member.name, prompt, model: cheapestTierOf(member), maxTotalS, timeoutMs, signal });
        if (!res || !res.ok) throw new Error(`member '${member.name}': ${(res && res.error) || 'no result'}`);
        return res.text;
    };
}
