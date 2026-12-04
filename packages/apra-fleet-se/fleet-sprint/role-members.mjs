// =============================================================================
// ROLE -> MEMBER RESOLUTION -- which member(s) a role dispatches to, given the
// launch's members and roleMap. One copy shared by the engine (runner.js) and
// the supervisor's launch preflight (src/supervisor/api.mjs), so both always
// agree on who serves a role.
// =============================================================================

import { ROLE_BACKLOG } from './backlog-role.mjs';
import { ROLE_KB_MAINTAINER } from './kb-maintainer.mjs';

/**
 * @param {{ members: string[], roleMap?: Record<string, string[]>|null }} opts
 *   members: the launch's physical members; roleMap: the normalized role map.
 * @returns {{
 *   roleMapSpecialists: Set<string>,
 *   backlogRoleMapMembers: Set<string>,
 *   unmappedRoleFallbackPool: string[],
 *   getMemberForRole: (role: string) => string,
 *   getMembersForRole: (role: string) => string[],
 * }}
 */
export function createRoleMemberResolver({ members, roleMap = null }) {
    // A member named in ANY roleMap value is a "specialist" for whatever
    // role(s) named it -- e.g. a member pinned to roleMap.reviewer has been
    // deliberately reserved for review. Without this, a role the caller left
    // UNMAPPED falls back to raw array position (members[0], or "all
    // members" for doer/reviewer), which can silently hand that specialist's
    // dedicated machine an unrelated role (or vice versa) purely because of
    // where it happens to sit in `members` -- not because anyone intended it.
    // Members named in NO roleMap value ("generalists") are therefore the
    // correct default pool for any unmapped role: they are, by construction,
    // the members nobody has already committed to something specific.
    // If every member is a specialist (no generalists exist), there is no
    // safer pool to prefer, so this degrades to the original members
    // fallback -- unchanged behavior in that case, and also unchanged
    // whenever roleMap is absent entirely (every member is a generalist).
    const roleMapSpecialists = new Set();
    if (roleMap) {
        for (const [role, list] of Object.entries(roleMap)) {
            // kb_maintainer is not a dispatched role: naming a member as its
            // repository's KB maintainer must not take it out of the
            // generalist pool for unmapped roles.
            if (role === ROLE_KB_MAINTAINER) continue;
            if (Array.isArray(list)) for (const m of list) roleMapSpecialists.add(m);
        }
    }
    // apra-fleet: roleMap.backlog members are excluded from BOTH the
    // generalist pool and its degenerate members fallback -- not just
    // from the generalist filter -- because the orchestrator role may be a
    // shared/unreservable, git-less member (docs/design-orchestrator-
    // worktree-model-v2.md). Without this, the "every member is a specialist"
    // degradation re-selects the orchestrator for OTHER unmapped roles
    // (harvester/planner/deployer/etc.), silently undoing the branchEnsureMembers
    // removal and every probeFileExists/publishGitMember fix elsewhere in this
    // runner.js: those call getMemberForRole()/getMembersForRole() for roles that
    // still expect a real git checkout.
    const backlogRoleMapMembers = new Set(
        (roleMap && Array.isArray(roleMap[ROLE_BACKLOG]))
            ? roleMap[ROLE_BACKLOG]
            : []
    );
    const unmappedRoleFallbackPool = (() => {
        const eligible = members.filter((m) => !backlogRoleMapMembers.has(m));
        const generalists = eligible.filter((m) => !roleMapSpecialists.has(m));
        if (generalists.length > 0) return generalists;
        if (eligible.length > 0) return eligible;
        // Every physical member IS the mapped orchestrator (e.g. a single-member
        // launch that role-maps the same member as both a dispatch role and
        // orchestrator): there is no other member to fall back to, so this
        // degrades to the original members behavior rather than
        // resolving to an empty pool.
        return members;
    })();

    const getMemberForRole = (role) => {
        if (roleMap && roleMap[role] && roleMap[role].length > 0) {
            return roleMap[role][0];
        }
        return unmappedRoleFallbackPool[0];
    };

    const getMembersForRole = (role) => {
        if (roleMap && roleMap[role]) {
            return roleMap[role];
        }
        // Role keys MUST be the canonical lowercase contracts.ROLES strings
        // (ROLE_DOER/ROLE_REVIEWER), which is exactly what every call site
        // passes -- a capitalized literal here would silently never match.
        if (role === 'doer' || role === 'reviewer') {
            return unmappedRoleFallbackPool; // generalists act as Doers/Reviewers by default
        }
        return [unmappedRoleFallbackPool[0]];
    };

    return { roleMapSpecialists, backlogRoleMapMembers, unmappedRoleFallbackPool, getMemberForRole, getMembersForRole };
}
