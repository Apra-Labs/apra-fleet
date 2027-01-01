// =============================================================================
// fleet-sprint supervisor -- operator HTTP endpoints (apra-fleet-eft.4.4)
// members / backlog / sprints CRUD / stop proxy
// =============================================================================
//
// The six operator-facing endpoints the always-on supervisor (server.mjs)
// exposes on top of its lifecycle-owned /api/health and /api/shutdown:
//
//   GET  /api/members          list_members plus a live-reservation overlay
//   GET  /api/backlog          the fleet backlog
//   POST /api/sprints          validated launch; forwards the per-request goal
//                              into the detached child's argv (eft.4.2 spawner)
//   POST /api/sprints/check    the launch's set-up check alone; changes nothing
//   GET  /api/sprints          every live sprint (from the reservation ledger)
//   GET  /api/sprints/:id      LIVE child state proxied from the child's /state
//                              when running, else the historical record
//   POST /api/sprints/:id/stop proxy the child's own cooperative /stop endpoint
//   POST /api/sprints/:id/decisions/:decisionId  answer a pending operator decision (proxied to the child)
//
// SINGLE SOURCE OF TRUTH FOR VALIDATION (acceptance criterion): request
// validation REUSES the exported runner.js helpers validateIssueId /
// validateBranchName and the cli.mjs resolveRoleMap helper -- it never
// re-implements the id/branch regexes here. A malformed issue id or branch name
// is rejected with a 400 that names the offending field, before any child is
// spawned. apra-fleet-ymf.1: `issue` accepts the SAME comma-separated
// multi-root form as the CLI's `--issue` flag (splitIssueIds() mirrors
// bin/cli.mjs:468's split/trim/filter exactly) -- each id is validated
// individually and forwarded as `issueRoots` (a string[], one root per
// entry), never as one opaque joined string.
//
// COLLABORATOR SEAMS: every side-effecting collaborator (spawner, ledger,
// history, member/backlog sources, and the child HTTP proxies) is injected, so
// this module is unit-testable without real processes, sockets, or a live
// fleet transport. eft.5.2's all-or-nothing member-union overlap check (409 on
// conflict, see defaultMemberOverlapGuard() below) is the DEFAULT `beforeLaunch`
// -- it runs unless a caller injects its own, e.g. to compose it with the
// eft.5.3 issue-scope guard. The check runs strictly BEFORE ledger.claim(), so
// a rejected launch never touches the ledger (byte-identical, no partial claim).
// =============================================================================

import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { readJsonBody, sendJson } from './server.mjs';
import { validateDecisionNotify } from '../../fleet-sprint/decision-notify.mjs';
import { validateIssueId, validateBranchName, validateBranchPair, validateGoal, validateMaxCycles, validateBudget, validateDispatchTimeoutS, validateSprintName } from '../../fleet-sprint/runner.js';
import { defaultSprintName } from './sprint-name.mjs';
import { resolveRoleMap } from '../../bin/cli.mjs';
import { resolveBacklogRoleAlias, ROLE_BACKLOG, ROLE_BACKLOG_ALIAS } from '../../fleet-sprint/backlog-role.mjs';
import { normalizeRole } from '../../fleet-sprint/contracts.mjs';
import { resolveTierPolicy, parseTierOverrides, DEFAULT_TIER_POLICY } from '../../fleet-sprint/tier-policy.mjs';
import { launchTierRefusals } from '../../fleet-sprint/tier-eligibility.mjs';
import { isDeterministicTerminalReason, HISTORY_EVENTS } from './history.mjs';
import { defaultHasTerminalState } from './watchdog.mjs';
import { terminalInfoFromState, terminalInfoFromHistory } from './pr-not-opened.mjs';
import { stopResultFromState } from './stop-child.mjs';
import { toBeadsSummary } from './beads-identity.mjs';
import { unpushedBeadsMessage, UNPUSHED_BEADS_REMEDY } from './beads-pushed-check.mjs';
import { fleetMembersUnavailableReason, fleetMembersStoppedByUserReason } from './fleet-members.mjs';
import { CHECK_NOTES, CHECK_ONLY_BUDGET_MS, LAUNCH_CHECK_BUDGET_MS, QUIET_CODES, checkItemsOpen, finding, previewItems } from './sprint-check.mjs';
import { resolveStringRefs } from '@apralabs/apra-fleet-workflow/viewer/lean-state';
import { buildSprintSummary, runSummaryFromState, runSummaryFromHistoryEvent } from './sprint-summary.mjs';

/** This module's own on-disk path -- the default build-version stamp's source (see defaultBuildVersion() below). */
const API_MODULE_PATH = fileURLToPath(import.meta.url);

/** A controller error carrying an HTTP status and (optionally) the bad field. */
/** Hard cap on a generated sprint id's length (it is also the --run-id, ledger key and log file stem). */
export const MAX_SPRINT_ID_LENGTH = 48;
const SPRINT_ID_ROOT_LENGTH = 20;

/**
 * Bounded, launch-unique sprint id: `<first-root>-<count>-<hash>-<uuid8>`.
 * The full issue list is NOT encoded in the id (it lives in the sprint
 * record's issueRoots and the child argv), so the id -- and the log file name
 * derived from it -- stays the same length for 1 or 100 roots. Uniqueness
 * per launch comes from the uuid fragment.
 * @param {string} issue - comma-joined issue roots
 * @returns {string}
 */
export function defaultGenerateSprintId(issue) {
    const roots = String(issue ?? '').split(',').map((r) => r.trim()).filter(Boolean);
    const first = (roots[0] ?? 'sprint').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, SPRINT_ID_ROOT_LENGTH);
    const hash = createHash('sha256').update(roots.join(',')).digest('hex').slice(0, 6);
    return `${first}-${roots.length}-${hash}-${randomUUID().slice(0, 8)}`;
}

export class ApiError extends Error {
    /**
     * @param {number} status
     * @param {string} message
     * @param {string} [field]
     */
    constructor(status, message, field) {
        super(message);
        this.name = 'ApiError';
        this.status = status;
        if (field) this.field = field;
    }
}

/**
 * apra-fleet-ymf.1: split a request's `issue` field into individual ids,
 * mirroring bin/cli.mjs:468's `values.issue.split(',').map(s =>
 * s.trim()).filter(Boolean)` exactly -- so a comma-separated multi-root
 * request (`{"issue": "epic-1,epic-2"}`) reaches the same targetIssues shape
 * the CLI path already feeds runner.js, instead of 400ing on the whole
 * opaque string. A non-string `value` (including `undefined`) returns `[]`
 * so the caller falls through to `validateIssueId(value)` for byte-identical
 * error text on the missing/malformed cases this never used to split.
 * @param {*} value
 * @returns {string[]}
 */
function splitIssueIds(value) {
    if (typeof value !== 'string') return [];
    return value.split(',').map((s) => s.trim()).filter(Boolean);
}

/** Normalize a `members` request value (array OR comma string) into a deduped array. */
function normalizeMembers(value) {
    let items;
    if (Array.isArray(value)) items = value;
    else if (typeof value === 'string') items = value.split(',');
    else return [];
    const out = [];
    const seen = new Set();
    for (const raw of items) {
        if (typeof raw !== 'string') continue;
        const m = raw.trim();
        if (m.length === 0 || seen.has(m)) continue;
        seen.add(m);
        out.push(m);
    }
    return out;
}

/**
 * The full member set a reservation covers: the union of --members and every
 * roleMap value. `exclude` (unreservable member names -- see
 * unreservableMemberNamesFromList() below) is subtracted from the union: a shared
 * backlog member is never part of a sprint's exclusive reservation, so it
 * never reaches `beforeLaunch` or `ledger.claim`.
 */
function memberUnion(members, roleMap, exclude) {
    const seen = new Set();
    const out = [];
    const add = (m) => {
        if (typeof m === 'string' && m.length > 0 && !seen.has(m) && !(exclude && exclude.has(m))) {
            seen.add(m);
            out.push(m);
        }
    };
    for (const m of members) add(m);
    if (roleMap && typeof roleMap === 'object') {
        for (const list of Object.values(roleMap)) {
            if (Array.isArray(list)) for (const m of list) add(m);
        }
    }
    return out;
}

/**
 * Pure extractor: the set of member names flagged `unreservable: true` in an
 * ALREADY-FETCHED `listMembers()`-shaped result (raw array or `{members}`).
 * No I/O, so callers that already hold a fetched list (e.g. `launch()` below,
 * which needs exactly one listMembers() read shared with the overlap guard)
 * never trigger a second fetch just to compute this.
 * @param {object|object[]} raw
 * @returns {Set<string>}
 */
function unreservableMemberNamesFromList(raw) {
    const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.members) ? raw.members : []);
    const out = new Set();
    for (const m of list) {
        if (m && typeof m === 'object' && m.name && m.unreservable) out.add(m.name);
    }
    return out;
}


/**
 * Human-readable rejection message naming every conflicting sprint and the
 * overlapping member names, for surfacing to the launch caller / API response.
 * @param {Array<{ sprintId: string, members: string[] }>} conflicts
 * @returns {string}
 */
export function formatMemberConflict(conflicts) {
    const parts = conflicts.map((c) => {
        const head = `sprint '${c.sprintId}' already claims [${c.members.join(', ')}]`;
        return `${head} (${c.serverOnly ? serverOnlyHolderRecovery(c.sprintId, c.members) : ledgerHolderRecovery(c.sprintId)})`;
    });
    return `member overlap rejects launch: ${parts.join('; ')}`;
}

/**
 * Recovery text for a holder in this supervisor's own ledger. The fleet
 * member_reservation tool cannot clear such a hold (it answers "not
 * reserved"); only the supervisor's admin route does.
 * @param {string} sprintId
 * @returns {string}
 */
export function ledgerHolderRecovery(sprintId) {
    return `held in this supervisor's ledger; if that sprint is gone or wedged, release it with ` +
        `POST /api/reservations/${encodeURIComponent(sprintId)}/force-release (admin role) -- ` +
        `the fleet member_reservation tool does not clear a supervisor-ledger hold`;
}

/**
 * Recovery text for a holder that only the fleet server knows about (no
 * ledger entry in this supervisor). Such a holder may be a live sprint launched
 * directly through the CLI, so it is never released automatically unless the
 * stale-holder rule (isProvablyDeadHolder) proves it dead; the operator gets the
 * exact commands instead.
 * @param {string} holderId
 * @param {string[]} members
 * @returns {string}
 */
export function serverOnlyHolderRecovery(holderId, members) {
    const perMember = members
        .map((m) => `member_reservation {"member_name":"${m}","action":"force_release"}`)
        .join(' ; ');
    return `held on the fleet server by '${holderId}', which is not a sprint of this supervisor and may still be running ` +
        `(for example a sprint launched directly from the CLI). If that sprint is gone, release it with ` +
        `POST /api/reservations/${encodeURIComponent(holderId)}/force-release, or per member: ${perMember}`;
}

/**
 * A copy of a listMembers()-shaped result with `reservedBy` cleared on every
 * member whose stale reservation was just released, so the overlap guard
 * judges the post-release state without a second fleet read.
 * @param {object|object[]} raw
 * @param {Array<{ member: string, holder: string }>} released
 * @returns {{ members: object[] }}
 */
function withoutReleasedHolders(raw, released) {
    const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.members) ? raw.members : []);
    const byMember = new Map(released.map((r) => [r.member, r.holder]));
    return {
        members: list.map((m) => (m && typeof m === 'object' && byMember.has(m.name) && m.reservedBy === byMember.get(m.name)
            ? { ...m, reservedBy: null }
            : m)),
    };
}

/**
 * History events that prove a sprint id is no longer running: this
 * supervisor launched it and recorded its end (exit, finish, launch failure)
 * or released its reservation after confirming the child gone.
 * FORCE_RELEASED is NOT in this set: it proves death only when the kill is
 * recorded as having landed (see isDeadHolderEvent).
 */
const DEAD_HOLDER_EVENTS = new Set([
    HISTORY_EVENTS.ABORTED_BY_RESTART,
    HISTORY_EVENTS.AUTO_RELEASED,
    HISTORY_EVENTS.CHILD_EXITED,
    HISTORY_EVENTS.FINISHED,
    HISTORY_EVENTS.LAUNCH_FAILED,
]);

/**
 * True when one history event proves its sprint id dead. A FORCE_RELEASED
 * event counts only when the ledger path recorded `killed === true` (the kill
 * signal landed or the pid was already gone). A failed kill (EPERM), an entry
 * with no child pid (`killed` absent), a legacy event without the field, and
 * a fleet-server-only release (`serverOnly`, nothing killed; a live CLI
 * sprint can re-reserve under the same id) never do.
 * @param {object} e
 * @returns {boolean}
 */
function isDeadHolderEvent(e) {
    if (!e || typeof e !== 'object') return false;
    if (e.event === HISTORY_EVENTS.FORCE_RELEASED) return e.killed === true && e.serverOnly !== true;
    return DEAD_HOLDER_EVENTS.has(e.event);
}

/**
 * The stale-holder rule (docs/supervisor-api.md "Stale server-side
 * reservations"). A fleet-server reservation holder is provably dead ONLY
 * when (1) this supervisor's ledger holds no entry for it AND (2) this
 * supervisor's history records a terminal or release event for exactly that
 * id. Absence from the ledger alone proves nothing: a sprint launched
 * directly through the CLI is live but never in this ledger, and an
 * older-version holder written as a branch name has no history either. Both
 * keep the 409 with the recovery commands instead.
 * @param {string} holderId
 * @param {{ get: (id: string) => object|undefined }} ledger
 * @param {{ forSprint?: (id: string) => object[] }} history
 * @returns {{ dead: boolean, event?: string }}
 */
export function isProvablyDeadHolder(holderId, ledger, history) {
    if (typeof holderId !== 'string' || holderId.length === 0) return { dead: false };
    if (ledger.get(holderId)) return { dead: false };
    if (!history || typeof history.forSprint !== 'function') return { dead: false };
    let events;
    try { events = history.forSprint(holderId); } catch { return { dead: false }; }
    const hit = (events ?? []).filter(isDeadHolderEvent).pop();
    return hit ? { dead: true, event: hit.event } : { dead: false };
}

/**
 * apra-fleet-eft.5.2 (extended by eft.26.2, Hole 2): the DEFAULT member-axis
 * overlap guard used as `beforeLaunch` when the caller does not inject its
 * own. All-or-nothing: ANY member in the incoming union (members + every
 * roleMap value, INCLUDING the backlog role UNLESS that member is
 * flagged `unreservable` -- memberUnion() already folds roleMap values in and
 * subtracts unreservable names) that is also held by any OTHER active
 * reservation rejects
 * the ENTIRE launch with a 409, naming the conflicting sprint id(s) and the
 * specific overlapping member names. This throws BEFORE ledger.claim() is
 * ever called, so a rejected launch leaves the ledger byte-identical -- no
 * partial claim.
 *
 * Two reservation sources are consulted, merged into ONE conflict set:
 *   1. This supervisor's OWN ledger (`ledger.list()`) -- reservations made by
 *      launches routed through THIS supervisor's POST /api/sprints.
 *   2. (eft.26.2) The fleet server's OWN per-member `reservedBy` record, read
 *      via the injected `listMembers` (the same collaborator GET /api/members
 *      already uses) -- reservations made by ANY OTHER means, e.g. a
 *      workflow/cli-launched sprint that reserved directly via
 *      `member_reservation` (apra-fleet-eft.26.1) and was never routed
 *      through this ledger at all. Without this second source, a launch could
 *      land a member ALREADY reserved server-side and the two sprints would
 *      interleave dispatches on it.
 *
 * `listMembers` is optional (backward compatible: omitting it checks only the
 * local ledger, exactly as before eft.26.2).
 *
 * apra-fleet: the caller MAY pass `ctx.membersList` -- an already-fetched
 * `listMembers()` result -- to skip this guard's own fetch entirely. `launch()`
 * already needs one `listMembers()` read to compute the unreservable-exclude
 * set for `memberUnion()`; without this, that same read was repeated here,
 * opening a second short-lived MCP transport for what is logically one
 * request-scoped read.
 *
 * @param {{ list: () => Array<{ sprintId: string, members?: string[] }> }} ledger
 * @param {() => Promise<object|object[]>|object|object[]} [listMembers]
 * @returns {(ctx: { members: string[], issueRoots: string[], membersList?: object|object[] }) => Promise<void>}
 */
export function defaultMemberOverlapGuard(ledger, listMembers) {
    return async ({ members: requestMembers, membersList }) => {
        const requestSet = new Set(requestMembers ?? []);
        // sprintId -> Set<member>, merged across both sources so a member
        // conflicting via both the local ledger AND the server record is
        // named once, not twice.
        const conflictsBySprint = new Map();
        const addConflict = (sprintId, member) => {
            if (!sprintId) return;
            if (!conflictsBySprint.has(sprintId)) conflictsBySprint.set(sprintId, new Set());
            conflictsBySprint.get(sprintId).add(member);
        };

        const ledgerIds = new Set();
        for (const reservation of ledger.list()) {
            ledgerIds.add(reservation.sprintId);
            for (const m of (reservation.members ?? [])) {
                if (requestSet.has(m)) addConflict(reservation.sprintId, m);
            }
        }

        // eft.26.2: also consult the fleet server's own reservedBy record so
        // a server-side reservation made by other means (not this ledger) is
        // still caught. Best-effort: a failure to reach listMembers must not
        // block the local-ledger check above from still protecting the launch.
        if (membersList !== undefined || typeof listMembers === 'function') {
            try {
                const raw = membersList !== undefined ? membersList : await listMembers();
                const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.members) ? raw.members : []);
                for (const m of list) {
                    if (!m || typeof m !== 'object') continue;
                    if (m.unreservable) continue;
                    if (m.name && m.reservedBy && requestSet.has(m.name)) {
                        addConflict(m.reservedBy, m.name);
                    }
                }
            } catch {
                // Non-fatal: fall through with whatever the local ledger
                // already found. The server-side check is defense in depth on
                // top of the ledger, not a replacement for it.
            }
        }

        if (conflictsBySprint.size > 0) {
            const conflicts = [...conflictsBySprint.entries()]
                .map(([sprintId, members]) => ({
                    sprintId,
                    members: [...members].sort(),
                    // A holder only the fleet server knows: the message names
                    // the recovery (it may be a live CLI sprint, so it is never
                    // released here).
                    ...(ledgerIds.has(sprintId) ? {} : { serverOnly: true }),
                }))
                .sort((a, b) => a.sprintId.localeCompare(b.sprintId));
            throw new ApiError(409, formatMemberConflict(conflicts), 'members');
        }
    };
}

/** `work`, or an inconclusive unpushed-beads answer when it takes longer than `ms`. */
function withinBudget(work, ms) {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ pending: null, why: `no answer within ${ms / 1000} s` }), ms); });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** The finding code of a beforeLaunch refusal. */
function overlapCode(err) {
    if (err.field === 'members') return 'member_in_use';
    if (err.status === 400) return 'item_not_found';
    return err.status === 409 ? 'item_in_use' : 'items_unverified';
}

/** Whether a launch was refused only because another sprint has a member or an item: that passes. */
function isInUse(err) {
    const codes = (Array.isArray(err?.findings) ? err.findings : []).filter((f) => f.level === 'error').map((f) => f.code);
    return codes.length > 0 && codes.every((c) => c === 'member_in_use' || c === 'item_in_use');
}

/** Default child HTTP proxy: GET the child's viewer `/state` and JSON-parse it. */
export function proxyChildState(port, opts = {}) {
    const host = opts.host ?? '127.0.0.1';
    const timeoutMs = Number.isInteger(opts.timeoutMs) ? opts.timeoutMs : 2000;
    return new Promise((resolve, reject) => {
        // Whole-request deadline, as in proxyChildSummary below.
        const deadline = setTimeout(() => {
            reject(new Error('child /state timed out'));
            req.destroy();
        }, timeoutMs);
        deadline.unref?.();
        const req = http.request({ host, port, path: '/state', method: 'GET', timeout: timeoutMs }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                clearTimeout(deadline);
                const body = Buffer.concat(chunks).toString('utf-8');
                try { resolve(body.length ? JSON.parse(body) : {}); }
                catch (err) { reject(new Error(`child /state returned invalid JSON: ${err.message}`)); }
            });
        });
        req.on('timeout', () => { req.destroy(new Error('child /state timed out')); });
        req.on('error', (err) => { clearTimeout(deadline); reject(err); });
        req.end();
    });
}

/**
 * Per-child budget for GET /api/sprints' summary fan-out. Below the install
 * guard's 1.5 s budget for the whole list call, so one hung child cannot make
 * the guard lose the supervisor's sprint list.
 */
export const LIST_SUMMARY_TIMEOUT_MS = 1000;

/**
 * Default child HTTP proxy: GET the child's small run summary
 * (`/state?summary=1`, never lean-encoded) and JSON-parse it.
 */
export function proxyChildSummary(port, opts = {}) {
    const host = opts.host ?? '127.0.0.1';
    const timeoutMs = Number.isInteger(opts.timeoutMs) ? opts.timeoutMs : 2000;
    return new Promise((resolve, reject) => {
        // Whole-request deadline (the socket `timeout` alone is an idle
        // timer, which a slowly trickling child would never trip).
        const deadline = setTimeout(() => {
            reject(new Error('child /state?summary=1 timed out'));
            req.destroy();
        }, timeoutMs);
        deadline.unref?.();
        const req = http.request({ host, port, path: '/state?summary=1', method: 'GET', timeout: timeoutMs }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const body = Buffer.concat(chunks).toString('utf-8');
                clearTimeout(deadline);
                if (res.statusCode !== 200) { reject(new Error(`child /state?summary=1 answered ${res.statusCode}`)); return; }
                try { resolve(body.length ? JSON.parse(body) : null); }
                catch (err) { reject(new Error(`child /state?summary=1 returned invalid JSON: ${err.message}`)); }
            });
        });
        req.on('timeout', () => { req.destroy(new Error('child /state?summary=1 timed out')); });
        req.on('error', (err) => { clearTimeout(deadline); reject(err); });
        req.end();
    });
}

/**
 * A child `/state` payload with every lean `{ $ref }` marker expanded from its
 * `_strings` table and the table itself dropped (the resolved full tree that
 * GET /api/sprints/:id?full=1 returns). A payload without a table round-trips
 * unchanged.
 * @param {object|null} state
 * @returns {object|null}
 */
export function resolveChildState(state) {
    if (!state || typeof state !== 'object' || Array.isArray(state)) return state;
    const { _strings: table, ...rest } = state;
    return Array.isArray(table) ? resolveStringRefs(rest, table) : rest;
}

/** Default child HTTP proxy: POST the child's cooperative `/stop` endpoint. */
export function proxyChildStop(port, opts = {}) {
    const host = opts.host ?? '127.0.0.1';
    const timeoutMs = Number.isInteger(opts.timeoutMs) ? opts.timeoutMs : 2000;
    return new Promise((resolve, reject) => {
        // The child viewer's POST routes require a JSON content type
        // (request-guard.mjs), so send an empty JSON object.
        const data = Buffer.from('{}', 'utf-8');
        const req = http.request({
            host, port, path: '/stop', method: 'POST', timeout: timeoutMs,
            headers: { 'content-type': 'application/json', 'content-length': data.length },
        }, (res) => {
            res.resume();
            res.on('end', () => resolve({ statusCode: res.statusCode }));
        });
        req.on('timeout', () => { req.destroy(new Error('child /stop timed out')); });
        req.on('error', reject);
        req.end(data);
    });
}

/**
 * Default child HTTP proxy: POST a JSON body to the child viewer's generic
 * extension action route (`/extensions/:extId/actions/:actionId`) and return
 * { statusCode, body } (body parsed when JSON).
 */
export function proxyChildAction(port, extId, actionId, payload, opts = {}) {
    const host = opts.host ?? '127.0.0.1';
    const timeoutMs = Number.isInteger(opts.timeoutMs) ? opts.timeoutMs : 30000;
    const data = Buffer.from(JSON.stringify(payload ?? {}), 'utf-8');
    return new Promise((resolve, reject) => {
        const req = http.request({
            host, port, method: 'POST', timeout: timeoutMs,
            path: `/extensions/${encodeURIComponent(extId)}/actions/${encodeURIComponent(actionId)}`,
            headers: { 'content-type': 'application/json', 'content-length': data.length },
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf-8');
                let body = null;
                try { body = text ? JSON.parse(text) : null; } catch { body = { error: text.slice(0, 200) }; }
                resolve({ statusCode: res.statusCode, body });
            });
        });
        req.on('timeout', () => { req.destroy(new Error('child action timed out')); });
        req.on('error', reject);
        req.end(data);
    });
}

/** Longest operator answer the decision-answer route accepts. */
export const DECISION_ANSWER_MAX_CHARS = 4000;

/**
 * Pulls the pending-decision view out of a child /state payload: the decisions
 * extension's summary (never leaned, so the question and options are whole).
 * @param {object|null|undefined} state
 * @returns {{ pendingDecisions: object[], decisionState: string|null }}
 */
export function decisionsFromChildState(state) {
    const d = state && state.summary && state.summary.extensions && state.summary.extensions.decisions;
    const pendingDecisions = d && Array.isArray(d.pending) ? d.pending : [];
    return { pendingDecisions, decisionState: d && typeof d.state === 'string' ? d.state : null };
}

/**
 * apra-fleet-gey.2: default build-version stamp -- this module's own on-disk
 * mtime. This package runs directly from source (no separate compiled
 * artifact, no reliable package.json version bump per fix), and api.mjs IS
 * where the launch/relaunch logic this gate protects lives, so its mtime is
 * a fast, dependency-free proxy for "has the code changed since this process
 * started". Deliberately fs.statSync(), NOT a subprocess (e.g. `git
 * rev-parse HEAD`) -- this runs on every controller creation AND every
 * launch(), and a spawned subprocess there measurably added contention under
 * concurrent test/supervisor boots. Called ONCE at controller creation
 * (captures what this RUNNING process was started from) and again on every
 * launch() (reads what's on disk RIGHT NOW) -- see createSprintController()'s
 * `stampedBuildVersion` below. Returns `null` (never throws) when the file is
 * unreadable, so a stamp failure only skips the stale-build warning, it never
 * blocks a launch.
 * @returns {string|null}
 */
export function defaultBuildVersion() {
    try {
        return `${statSync(API_MODULE_PATH).mtimeMs}`;
    } catch {
        return null;
    }
}

/**
 * Create the supervisor sprint/member/backlog controller. All collaborators are
 * injected.
 *
 * @param {{
 *   ledger: {
 *     list: () => Array<object>,
 *     get: (id: string) => object|undefined,
 *     claim: (id: string, r: object) => Promise<object>,
 *   },
 *   spawner: {
 *     spawnSprint: (opts: object) => Promise<{ pid: number, port: number, args?: string[], logPath?: string }>,
 *     getLiveEntry?: (pid: number) => { port: number, logPath?: string }|undefined,
 *   },
 *   history?: {
 *     latestFor: (id: string) => object|undefined,
 *     forSprint: (id: string) => object[],
 *     latestForIssueRoot?: (issue: string) => object|undefined,
 *   },
 *   listMembers: () => Promise<object|object[]>|object|object[],
 *   getBacklog: () => Promise<any>|any,
 *   proxyState?: (port: number) => Promise<object>,
 *   proxyStop?: (port: number) => Promise<object>,
 *   resolvePort?: (pid: number|null) => number|undefined,
 *   hasTerminalState?: (sprintId: string, branch: string|null, reservedAt?: string) => object|null,
 *     apra-fleet-2l4.1: defaults to watchdog.mjs's defaultHasTerminalState()
 *     (a pure on-disk read of the engine's own persisted old_runs/<runId>.json
 *     terminal record). getSprint()/stopSprint() consult this BEFORE
 *     resolvePort()/proxyState()/proxyStop() -- a persisted terminal state can
 *     exist while the child's OS process is still alive in its post-terminal
 *     dashboard-linger window (its embedded HTTP viewer server closes before
 *     the process itself exits), a window PID-liveness-based resolvePort()
 *     cannot see on its own and would otherwise proxy into a closed port
 *     (ECONNREFUSED surfacing as a raw 500). Inject to stub without real fs
 *     reads in tests.
 *   beforeLaunch?: (ctx: { members: string[], issueRoots: string[] }) => Promise<void>|void,
 *     Defaults to defaultMemberOverlapGuard(ledger) (eft.5.2): rejects with a
 *     409 ApiError on any member overlap with an active reservation. Inject to
 *     override or compose (e.g. with the eft.5.3 issue-scope guard).
 *   generateSprintId?: (issue: string) => string,
 *   resolveRoleMap?: (raw: string|undefined) => Promise<object|undefined>,
 *   getBuildVersion?: () => string|null,
 *     apra-fleet-gey.2: defaults to defaultBuildVersion() (this module's own
 *     on-disk mtime via fs.statSync() -- deliberately NOT a `git rev-parse
 *     HEAD` subprocess; see defaultBuildVersion()'s own doc comment for why).
 *     Called once at controller creation to stamp what this process is
 *     running, and again on every launch() to read what's on disk now --
 *     see launch()'s buildVersionWarning below.
 *   checkBeadsPushed?: () => Promise<{ pending: boolean|null, why?: string }>,
 *     Unpushed-beads launch preflight (see beads-pushed-check.mjs): pending
 *     true -> 409 with the push remedy; null -> launch proceeds with a
 *     warning; absent -> no check.
 *   beforeMemberChecks?: () => Promise<unknown>,
 *     Awaited (bounded by the caller) before the unpushed-beads read and the
 *     member probes start, so that a wait for something else that holds the
 *     beads lock (a backlog export) does not use up the probes' time budget.
 *   beadsSize?: { getWarning: () => string|null },
 *     src/supervisor/beads-size.mjs's createBeadsSizeMonitor() handle. When
 *     its cached last check is over threshold (or failed), launch() adds the
 *     message to `warnings` (and `beadsSizeWarning`) and writes it at the top
 *     of the run log. Never blocks a launch; absent -> no size warning.
 *   beadsIdentity?: { get: () => object|null },
 *     src/supervisor/beads-identity.mjs's createBeadsIdentityState() handle.
 *     When present, launch() records toBeadsSummary(get()) as the ledger
 *     entry's `beads` field; absent (tests, older wiring) -> null.
 *   backlogMember?: { get: () => { member: { name: string }|null, status: 'ready'|'degraded', reason: string|null } },
 *     src/supervisor/backlog-member.mjs's ensureBacklogMember() handle. When
 *     present, launch() HARD-PINS roleMap.backlog to that member (see
 *     launch()): degraded -> 503 with the reason; member list unreadable ->
 *     503; absent backlog role -> injected; a different member -> 400.
 *     Absent (tests, older wiring) -> today's unpinned behaviour.
 *   checkMembers?: (opts: object) => Promise<object[]>,
 *     sprint-check.mjs's createMemberCheck() handle: the read-only member,
 *     repository and beads probes. Absent -> no member probes.
 *   beadsSnapshot?: () => { rows: object[]|null, asOf: number|null },
 *     The cached beads view's current rows, without starting a refresh.
 *     Absent -> no item findings beyond beforeLaunch.
 *   releaseMemberReservation?: ({ member: string, holder: string }) => Promise<{ ok: boolean, error?: string }>,
 *     Releases one member's fleet-server reservation, conditional on its
 *     holder. launch() calls it only for a holder isProvablyDeadHolder()
 *     proves dead; absent -> no server-side reservation is ever released.
 *   notices?: { launchConfig: Function, launchFailed: Function, launchSucceeded: Function },
 *     sprint-notices.mjs: the message for a launch that is refused, cannot be
 *     started, or whose started process gets no reservation. Absent -> none is sent.
 *   beadTitles?: (ids: string[]) => Promise<Record<string, string>|Map<string, string>>|Record<string, string>|Map<string, string>,
 *     Looks up the root beads' titles for the default sprint name (used
 *     only when the launch body has no `name`). Absent, or failing, the
 *     default name is built from the bead ids instead -- never a refusal.
 *   generateSprintName?: (beads: Array<{ id: string, title?: string }>, opts: { excludeMembers: string[] }) => Promise<{ name: string, description: string, source: string }>,
 *     The generateSprintName command (commands/generate-sprint-name.mjs),
 *     used for the name when the launch body has none. It always answers
 *     (its own default strategy on any LLM failure); should it still throw
 *     or return an unusable name, the title-based default is used. Absent
 *     -> the title-based default (sprint-name.mjs defaultSprintName).
 * }} deps
 */
// Every top-level key POST /api/sprints accepts (incl. aliases issue/target_issue,
// base/base_branch). Anything else is a 400.
const LAUNCH_FIELDS = new Set([
    'issue', 'target_issue', 'branch', 'base', 'base_branch', 'members', 'goal',
    'maxCycles', 'allowMissingMembers', 'requirementsFile', 'roleMap', 'budget',
    'phases', 'kbDemotionLoop', 'kb', 'tierPolicy', 'tierOverrides', 'decisionNotify',
    'overrideRelaunchGate', 'name', 'dispatchTimeoutS',
]);
// Known sprint/CLI arguments the launch API deliberately does not accept.
const CLI_ONLY_LAUNCH_FIELDS = new Set(['azdevops_pat_secret_name']);

export function createSprintController(deps = {}) {
    const { ledger, spawner } = deps;
    if (!ledger || typeof ledger.list !== 'function' || typeof ledger.get !== 'function' || typeof ledger.claim !== 'function') {
        throw new TypeError('createSprintController requires a ledger with list()/get()/claim()');
    }
    if (!spawner || typeof spawner.spawnSprint !== 'function') {
        throw new TypeError('createSprintController requires a spawner with spawnSprint()');
    }
    const history = deps.history ?? { latestFor: () => undefined, forSprint: () => [], latestForIssueRoot: () => undefined };
    const listMembers = deps.listMembers ?? (() => ({ members: [] }));
    const getBacklog = deps.getBacklog ?? (() => ({ tasks: [] }));
    const proxyState = deps.proxyState ?? proxyChildState;
    const proxySummary = deps.proxySummary ?? proxyChildSummary;
    const proxyStop = deps.proxyStop ?? proxyChildStop;
    const proxyAction = deps.proxyAction ?? proxyChildAction;
    const roleMapResolver = deps.resolveRoleMap ?? resolveRoleMap;
    const beadsIdentity = deps.beadsIdentity ?? null;
    // Launch preflight: () => Promise<{ pending: boolean|null, why?: string }>.
    // Absent (tests, older wiring) -> no unpushed-beads check.
    const checkBeadsPushed = typeof deps.checkBeadsPushed === 'function' ? deps.checkBeadsPushed : null;
    const beforeMemberChecks = typeof deps.beforeMemberChecks === 'function' ? deps.beforeMemberChecks : null;
    // Beads database size (beads-size.mjs monitor): the CACHED last check's
    // message, never a new measurement on the launch path. Warn only.
    const beadsSizeHandle = deps.beadsSize && typeof deps.beadsSize.getWarning === 'function' ? deps.beadsSize : null;
    const backlogMemberHandle = deps.backlogMember && typeof deps.backlogMember.get === 'function' ? deps.backlogMember : null;
    // ({ member, holder }) => Promise<{ ok: boolean, error?: string }>: releases
    // one member's fleet-server reservation, conditional on `holder`. Absent ->
    // launch never releases a server-side reservation.
    const releaseMemberReservation = typeof deps.releaseMemberReservation === 'function' ? deps.releaseMemberReservation : null;
    const checkMembers = typeof deps.checkMembers === 'function' ? deps.checkMembers : null;
    const beadsSnapshot = typeof deps.beadsSnapshot === 'function' ? deps.beadsSnapshot : null;
    const notices = deps.notices ?? null;
    const beadTitles = typeof deps.beadTitles === 'function' ? deps.beadTitles : null;
    // The default sprint name (sprint-name.mjs defaultSprintName) for a launch
    // whose body has no `name`: the root beads' titles when they can be read,
    // else their ids. Best effort -- a lookup failure never refuses a launch.
    const generateSprintName = typeof deps.generateSprintName === 'function' ? deps.generateSprintName : null;
    const defaultNameFor = async (issueIds, launchMembers = []) => {
        let titles = null;
        if (beadTitles) {
            try { titles = await beadTitles(issueIds); } catch { titles = null; }
        }
        const titleOf = (id) => {
            if (!titles) return '';
            const t = titles instanceof Map ? titles.get(id) : titles[id];
            return typeof t === 'string' ? t : '';
        };
        const beads = issueIds.map((id) => ({ id, title: titleOf(id) || undefined }));
        if (generateSprintName) {
            try {
                const generated = await generateSprintName(beads, { excludeMembers: launchMembers });
                const name = validateSprintName(generated && generated.name);
                if (name) return name;
            } catch (err) {
                console.warn(`[api] generateSprintName failed (${(err && err.message) || err}); using the default title-based name`);
            }
        }
        return defaultSprintName(beads) || null;
    };
    const beadsSummaryForLaunch = () => {
        if (!beadsIdentity || typeof beadsIdentity.get !== 'function') return null;
        try {
            return toBeadsSummary(beadsIdentity.get());
        } catch {
            return null;
        }
    };
    // eft.5.2: the default beforeLaunch is the all-or-nothing member-axis
    // overlap guard (409 on conflict), not a no-op. Callers may still inject
    // their own beforeLaunch (e.g. to compose it with the eft.5.3 issue-scope
    // guard) -- this default is what runs when nothing is injected.
    const beforeLaunch = deps.beforeLaunch ?? defaultMemberOverlapGuard(ledger, listMembers);
    const generateSprintId = deps.generateSprintId ?? defaultGenerateSprintId;
    const resolvePort = deps.resolvePort
        ?? ((pid) => (pid != null && spawner.getLiveEntry ? spawner.getLiveEntry(pid)?.port : undefined));
    // apra-fleet-2l4.1: same collaborator watchdog.mjs's classifySprint() uses
    // to distinguish CRASHED from FINISHED -- reused here so getSprint()/
    // stopSprint() can detect "already terminal" independently of PID
    // liveness, before ever touching the child's viewer port.
    const hasTerminalState = deps.hasTerminalState
        ?? ((sprintId, branch, reservedAt) => defaultHasTerminalState(sprintId, branch, undefined, reservedAt));
    const getBuildVersion = deps.getBuildVersion ?? defaultBuildVersion;
    // apra-fleet-gey.2: stamped ONCE, at controller creation (supervisor
    // startup) -- deliberately never re-read afterward, so this stays "what
    // code this running process was actually started from", distinct from
    // launch()'s own re-read of getBuildVersion() for "what's on disk now".
    const stampedBuildVersion = getBuildVersion();
    // Whether a sprint was started by a cloud order (cloud-orders.mjs).
    const isOrderSprint = typeof deps.isOrderSprint === 'function' ? deps.isOrderSprint : () => false;

    /** Validate a launch request against the SHARED runner.js helpers. */
    function validateLaunchRequest(body) {
        // Unknown top-level keys are a 400 naming the field(s): silently
        // dropping them let a documented-looking override vanish with a 201.
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
            throw new ApiError(400, 'request body must be a JSON object');
        }
        const unknownKeys = Object.keys(body).filter((k) => !LAUNCH_FIELDS.has(k));
        if (unknownKeys.length > 0) {
            const cli = unknownKeys.filter((k) => CLI_ONLY_LAUNCH_FIELDS.has(k));
            const msg = cli.length > 0
                ? `${cli.join(', ')}: a sprint/CLI argument that the supervisor launch API does not accept; it would never reach the sprint`
                    + (unknownKeys.length > cli.length ? `; unknown launch field(s): ${unknownKeys.filter((k) => !CLI_ONLY_LAUNCH_FIELDS.has(k)).join(', ')}` : '')
                : `unknown launch field(s): ${unknownKeys.join(', ')}; accepted fields: ${[...LAUNCH_FIELDS].join(', ')}`;
            throw new ApiError(400, msg, unknownKeys.join(','));
        }
        const rawIssue = body.issue ?? body.target_issue;
        const branch = body.branch;
        const base = body.base ?? body.base_branch;
        const members = normalizeMembers(body.members);

        // apra-fleet-ymf.1: `issue` may be a single id OR a comma-separated
        // list of ids (mirroring bin/cli.mjs:468's --issue flag / runner.js's
        // targetIssues), so it is split and EACH id validated individually
        // rather than passing the whole raw string to validateIssueId (whose
        // ISSUE_ID_PATTERN has no comma in its charset and would 400 the
        // entire multi-root request). When the split yields nothing (missing,
        // non-string, empty, whitespace-only, or comma-only input),
        // validateIssueId(rawIssue) is called directly on the ORIGINAL value
        // so the error text for those edge cases is byte-identical to the
        // pre-fix single-id behavior.
        const issueIds = splitIssueIds(rawIssue);
        if (issueIds.length === 0) {
            try { validateIssueId(rawIssue); }
            catch (err) { throw new ApiError(400, err.message, 'issue'); }
            // validateIssueId only throws on a falsy/malformed value, so an
            // empty split with a value it accepts should be unreachable --
            // guarded anyway so a launch can never proceed with zero roots.
            throw new ApiError(400, `[Arg Contract] issue must contain at least one id, got "${rawIssue}".`, 'issue');
        }
        for (const id of issueIds) {
            try { validateIssueId(id); }
            catch (err) { throw new ApiError(400, err.message, 'issue'); }
        }
        try { validateBranchName(branch, 'branch'); }
        catch (err) { throw new ApiError(400, err.message, 'branch'); }
        try { validateBranchName(base, 'base'); }
        catch (err) { throw new ApiError(400, err.message, 'base'); }
        try { validateBranchPair(branch, base); }
        catch (err) { throw new ApiError(400, err.message, 'branch'); }
        if (members.length === 0) {
            throw new ApiError(400, 'members must be a non-empty list of member names', 'members');
        }
        // goal / maxCycles / budget (optional): the SAME validators validateArgs
        // uses (sprint-args.mjs), so an invalid value is a 400 here instead of
        // a spawned child that reserves members and then dies at the arg contract.
        if (body.goal !== undefined) {
            try { validateGoal(body.goal); }
            catch (err) { throw new ApiError(400, err.message, 'goal'); }
        }
        if (body.maxCycles !== undefined) {
            try { validateMaxCycles(body.maxCycles); }
            catch (err) { throw new ApiError(400, err.message, 'maxCycles'); }
        }
        if (body.budget !== undefined) {
            try { validateBudget(body.budget); }
            catch (err) { throw new ApiError(400, err.message, 'budget'); }
        }
        // dispatchTimeoutS (optional): the per-dispatch time budget, checked by
        // the same validator as the CLI's --dispatch-timeout-s.
        if (body.dispatchTimeoutS !== undefined) {
            try { validateDispatchTimeoutS(body.dispatchTimeoutS); }
            catch (err) { throw new ApiError(400, err.message, 'dispatchTimeoutS'); }
        }
        // phases (optional): per-launch phase settings. Only `regression` is
        // supported: "run" (default) or "skip". Anything else is rejected here,
        // before any spawn, so a typo can never silently run or skip a phase.
        let skipRegression = false;
        if (body.phases !== undefined) {
            const phases = body.phases;
            if (phases === null || typeof phases !== 'object' || Array.isArray(phases)) {
                throw new ApiError(400, 'phases must be an object, e.g. {"regression":"skip"}', 'phases');
            }
            const unknownPhaseKeys = Object.keys(phases).filter((k) => k !== 'regression');
            if (unknownPhaseKeys.length > 0) {
                throw new ApiError(400, `phases has unknown key(s): ${unknownPhaseKeys.join(', ')}; only "regression" is supported`, 'phases');
            }
            if (phases.regression !== undefined && phases.regression !== 'run' && phases.regression !== 'skip') {
                throw new ApiError(400, `phases.regression must be "run" or "skip", got ${JSON.stringify(phases.regression)}`, 'phases');
            }
            skipRegression = phases.regression === 'skip';
        }
        // `issue` stays a single comma-joined string (the exact shape
        // buildSprintArgv/cli.mjs's --issue flag expects, and byte-identical
        // to the input for the single-id case); `issueIds` is the split array
        // callers use for issueRoots / per-root history lookups.
        // decisionNotify (optional): same JSON shape as the CLI's
        // --decision-notify; validated here so a bad value is a 400 before any
        // spawn. Forwarded to the child as a JSON string; credentials never
        // travel in the body (validateDecisionNotify rejects unknown keys).
        let decisionNotify;
        if (body.decisionNotify !== undefined && body.decisionNotify !== null && body.decisionNotify !== '') {
            try { validateDecisionNotify(body.decisionNotify); }
            catch (err) { throw new ApiError(400, err.message, 'decisionNotify'); }
            decisionNotify = typeof body.decisionNotify === 'string' ? body.decisionNotify : JSON.stringify(body.decisionNotify);
        }
        // kbDemotionLoop (optional): the reviewer KB demotion loop switch, "on"
        // (the engine default) or "off" -- the same values as the CLI's
        // --kb-demotion-loop. Anything else is a 400 before any spawn; omitted
        // means the child is launched without the flag (engine default).
        let kbDemotionLoop;
        if (body.kbDemotionLoop !== undefined) {
            if (body.kbDemotionLoop !== 'on' && body.kbDemotionLoop !== 'off') {
                throw new ApiError(400, `kbDemotionLoop must be "on" or "off", got ${JSON.stringify(body.kbDemotionLoop)}`, 'kbDemotionLoop');
            }
            kbDemotionLoop = body.kbDemotionLoop;
        }
        // kb (optional): the KB switch for this sprint, "on" (the engine
        // default) or "off" -- the same values as the CLI's --kb. Anything else
        // is a 400 before any spawn; omitted means no flag (engine default).
        let kb;
        if (body.kb !== undefined) {
            if (body.kb !== 'on' && body.kb !== 'off') {
                throw new ApiError(400, `kb must be "on" or "off", got ${JSON.stringify(body.kb)}`, 'kb');
            }
            kb = body.kb;
        }
        // tierPolicy (optional preset, default balanced) and tierOverrides
        // (object or JSON string): validated with the engine's own
        // resolveTierPolicy so a bad value is a 400 naming the field before
        // any spawn. The child always receives an explicit --tier-policy, so
        // a launch never depends on the child's own default.
        let tierOverrides;
        try { tierOverrides = parseTierOverrides(body.tierOverrides); }
        catch (err) { throw new ApiError(400, err.message, 'tierOverrides'); }
        try { resolveTierPolicy(body.tierPolicy, undefined); }
        catch (err) { throw new ApiError(400, err.message, 'tierPolicy'); }
        try { resolveTierPolicy(body.tierPolicy, tierOverrides); }
        catch (err) { throw new ApiError(400, err.message, 'tierOverrides'); }
        const tierPolicy = body.tierPolicy ?? DEFAULT_TIER_POLICY;
        // name (optional): the human-readable sprint name -- trimmed, printable
        // ASCII, at most SPRINT_NAME_MAX_LENGTH characters (the same validator
        // as the CLI's --sprint-name). Blank or omitted -> undefined, and
        // launch() generates a default from the root beads.
        let name;
        try { name = validateSprintName(body.name); }
        catch (err) { throw new ApiError(400, err.message, 'name'); }
        return { issue: issueIds.join(','), issueIds, branch, base, members, skipRegression, kbDemotionLoop, kb, tierPolicy, tierOverrides, decisionNotify, name };
    }

    // Required fields: a stand-in value lets the validator go on to the next
    // field. A field in `unusable` is never read by the checks.
    const REQUEST_STAND_INS = { issue: 'stand-in', branch: 'stand-in-sprint', base: 'stand-in-base', members: ['stand-in'] };
    const REQUEST_ALIASES = { issue: 'target_issue', base: 'base_branch' };

    /**
     * Every problem of a launch request, in the validator's order (the first
     * one is the launch's refusal). validateLaunchRequest() stops at its first
     * problem, so each bad field is taken out and the rest is validated again.
     * @returns {{ request: object|null, problems: ApiError[], unusable: Set<string> }}
     */
    function validateWholeRequest(body) {
        const problems = [];
        const unusable = new Set();
        let rest = body;
        for (let round = 0; round <= LAUNCH_FIELDS.size + 1; round += 1) {
            try {
                return { request: validateLaunchRequest(rest), problems, unusable };
            } catch (err) {
                if (!(err instanceof ApiError)) throw err;
                problems.push(err);
                if (!err.field) break;
                rest = { ...rest };
                for (const field of err.field.split(',')) {
                    delete rest[field];
                    delete rest[REQUEST_ALIASES[field]];
                    if (REQUEST_STAND_INS[field]) {
                        rest[field] = REQUEST_STAND_INS[field];
                        unusable.add(field);
                    }
                }
            }
        }
        return { request: null, problems, unusable };
    }

    // -- GET /api/members : list_members + live-reservation overlay -----------
    // apra-fleet-eft.26.2 (Hole 2): the overlay now surfaces BOTH reservation
    // sources -- this supervisor's own ledger (local launches) AND the fleet
    // server's own `reservedBy` record already present on each raw member
    // (e.g. set by a workflow/cli-launched sprint via `member_reservation`,
    // apra-fleet-eft.26.1, which never touches this ledger at all). The local
    // ledger wins when both are present (it is this supervisor's own,
    // most-specific knowledge); the server record is the fallback so a
    // member reserved by some OTHER means is still shown as reserved here,
    // not silently reported as free.
    async function members() {
        const raw = await listMembers();
        const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.members) ? raw.members : []);
        // member name -> sprintId that reserves it (first LOCAL reservation wins).
        const reservedBy = new Map();
        for (const r of ledger.list()) {
            for (const m of (r.members ?? [])) {
                if (!reservedBy.has(m)) reservedBy.set(m, r.sprintId);
            }
        }
        return {
            members: list.map((m) => {
                const base = typeof m === 'string' ? { name: m } : { ...m };
                const sid = reservedBy.get(base.name) ?? base.reservedBy ?? null;
                return { ...base, reserved: sid != null, reservedBy: sid };
            }),
        };
    }

    // -- GET /api/backlog -----------------------------------------------------
    async function backlog() {
        const result = await getBacklog();
        const freshness = ledger.getScopeFreshness();
        return { ...result, scopeFreshness: freshness };
    }

    /**
     * Everything between a launch request and the spawn, for both callers:
     *   apply: true  -- the launch. Same guards, order, texts and side effects
     *     as ever (it may release a proven dead reservation and pull beads).
     *     The first refusal is thrown, with every finding as `err.findings`.
     *   apply: false -- the set-up check. Nothing is changed: the steps with a
     *     side effect are judged on what is already known. Returns findings.
     * Once a launch is refused, the rest of it runs like the check.
     */
    async function prepareLaunch(body, { apply, order = false }) {
        const found = { findings: [], refusal: null };
        try {
            return await runPreparation(body, { apply, found, order });
        } catch (err) {
            // Collecting more findings must never replace a refusal, nor turn
            // a check into a server error.
            if (err === found.refusal || (apply && !found.refusal)) throw err;
            found.findings.push(finding('warning', 'check_failed', `The rest of the set-up was not checked: ${(err && err.message) || err}.`));
            if (!apply) return { findings: found.findings };
            throw Object.assign(found.refusal, { findings: found.findings });
        }
    }

    async function runPreparation(body, { apply, found, order }) {
        const { findings } = found;
        const refuse = (code, err, member) => {
            found.refusal ??= err;
            findings.push(finding('error', code, err.message, member));
        };
        const warnOf = (code, sentence) => findings.push(finding('warning', code, sentence));
        const throwRefusal = () => { throw Object.assign(found.refusal, { findings }); };

        const { request, problems, unusable } = validateWholeRequest(body);
        for (const err of problems) {
            refuse(err.field === 'branch' && /must differ from/.test(err.message) ? 'branch_same_as_base' : 'request_invalid', err);
        }
        if (!request) {
            if (apply) throwRefusal();
            return { findings };
        }
        const { issue, issueIds, branch, base, skipRegression, kbDemotionLoop, kb, tierPolicy, tierOverrides, decisionNotify, name: requestedName } = request;
        const members = unusable.has('members') ? [] : request.members;
        const issuesKnown = !unusable.has('issue');
        // An '@file' roleMap is a CLI-only convenience: over HTTP it would make
        // the supervisor read an arbitrary server-side path named by the request
        // body, and the alias warning could not be computed from it. Reject it.
        if (typeof body.roleMap === 'string' && body.roleMap.trim().startsWith('@')) {
            refuse('role_map_invalid', new ApiError(400, "[Arg Contract] roleMap '@file' references are not accepted over HTTP; send the role map as a JSON object or JSON string", 'roleMap'));
        }
        const rawRoleMap = body.roleMap === undefined || findings.some((f) => f.code === 'role_map_invalid')
            ? undefined
            : (typeof body.roleMap === 'string' ? body.roleMap : JSON.stringify(body.roleMap));
        // Backlog-role alias: a conflicting deprecated-alias/backlog
        // pair is a 400 on field 'roleMap' (before any child spawns); the
        // deprecation warning for the alias is surfaced in the response. The
        // operator's ORIGINAL (key-normalized, alias intact) map is what the
        // child CLI receives, so its run log carries the warning too.
        let aliasWarnings = [];
        let forwardRoleMap;
        if (rawRoleMap !== undefined) {
            let parsedRaw;
            try { parsedRaw = JSON.parse(rawRoleMap); } catch { parsedRaw = undefined; }
            if (parsedRaw && typeof parsedRaw === 'object' && !Array.isArray(parsedRaw)) {
                const normalizedRaw = {};
                for (const [k, v] of Object.entries(parsedRaw)) normalizedRaw[normalizeRole(k)] = v;
                try {
                    aliasWarnings = resolveBacklogRoleAlias(normalizedRaw).warnings;
                } catch (err) {
                    refuse('role_map_invalid', new ApiError(400, `[Arg Contract] Invalid roleMap: ${err.message}`, 'roleMap'));
                }
                forwardRoleMap = normalizedRaw;
            }
        }
        let roleMap;
        try {
            roleMap = await roleMapResolver(rawRoleMap);
        } catch (err) {
            if (!findings.some((f) => f.code === 'role_map_invalid')) refuse('role_map_invalid', new ApiError(400, err.message, 'roleMap'));
        }
        // A wrong request is answered at once, before anything is read.
        if (apply && found.refusal) throwRefusal();
        // apra-fleet: ONE listMembers() read, shared with beforeLaunch below
        // (via ctx.membersList) -- both need to know which members are
        // currently flagged unreservable, and issuing two separate fetches
        // per launch opened two separate short-lived MCP transports for what
        // is logically one request-scoped read. A fetch failure here degrades
        // to "no member known unreservable" (best-effort, not the sole
        // enforcement point -- member-reservation.ts's server-side no-op
        // still protects a flagged member even if this can't see it) and
        // leaves membersListRaw undefined so beforeLaunch falls back to its
        // own (equally best-effort) fetch attempt.
        // Backlog hard pin, part 1: a supervisor whose backlog member is
        // not ready cannot launch at all (before any member read or spawn).
        let pinnedBacklogName = null;
        if (backlogMemberHandle) {
            const st = backlogMemberHandle.get() ?? {};
            if (st.status !== 'ready' || !st.member || !st.member.name) {
                refuse('backlog_member_not_ready', new ApiError(503, `this supervisor's backlog member is not ready: ${st.reason ?? 'unknown reason'}`));
                if (apply) throwRefusal();
            } else {
                pinnedBacklogName = st.member.name;
            }
        }
        let membersListRaw;
        let membersListError = null;
        try {
            membersListRaw = await listMembers();
        } catch (err) {
            membersListError = err && err.message ? err.message : String(err);
            console.error(`[unreservable] listMembers() failed while computing the unreservable-member exclude set (treating as none this launch): ${membersListError}`);
            membersListRaw = undefined;
        }
        // The fleet server was stopped on purpose ('apra-fleet stop'): refuse
        // the launch with that actionable message instead of spawning a
        // sprint that could only fail at connect.
        const stoppedByUser = fleetMembersStoppedByUserReason(membersListRaw);
        if (stoppedByUser) refuse('fleet_server_stopped', new ApiError(503, stoppedByUser));
        // Backlog hard pin, part 2: the pin is only enforceable against a
        // member list that was actually read. listFleetMembers() never
        // throws, so its unavailable marker (not the catch above) is the
        // production signal; either one refuses the launch -- never a
        // silent skip of the check.
        if (pinnedBacklogName) {
            const unavailable = membersListError ?? fleetMembersUnavailableReason(membersListRaw);
            if (unavailable) {
                refuse('backlog_member_unverified', new ApiError(503, `cannot verify backlog member '${pinnedBacklogName}': fleet member list unavailable (${unavailable})`));
            }
        }
        const unreservable = membersListRaw !== undefined ? unreservableMemberNamesFromList(membersListRaw) : new Set();
        const union = memberUnion(members, roleMap, unreservable);

        // The member probes start here and run beside the steps below; they
        // are awaited before the reservation guards. Commands that open a
        // beads database wait for the unpushed-beads read (one lock).
        // That read starts here too, so that a slow sprint name does not use up
        // the probes' time; its answer is judged at its own place below.
        // Whatever else holds the beads lock ends first, outside the budget.
        if (beforeMemberChecks && (checkBeadsPushed || checkMembers)) await Promise.resolve().then(beforeMemberChecks).catch(() => {});
        const beadsPushedRead = checkBeadsPushed
            ? Promise.resolve().then(checkBeadsPushed).catch((err) => ({ pending: null, why: `the probe threw: ${(err && err.message) || err}` }))
            : null;
        const probing = checkMembers ? checkMembers({
            members,
            roleMap: pinnedBacklogName ? { ...(roleMap ?? {}), [ROLE_BACKLOG]: [pinnedBacklogName] } : roleMap,
            membersList: membersListRaw,
            base: unusable.has('base') ? null : base,
            allowMissingMembers: Boolean(body.allowMissingMembers),
            budgetMs: apply ? LAUNCH_CHECK_BUDGET_MS : CHECK_ONLY_BUDGET_MS,
            ...(beadsPushedRead ? { beadsGate: beadsPushedRead } : {}),
            heldMembers: new Set(ledger.list().flatMap((r) => r.members ?? [])),
        }) : null;
        // The sprint's human-readable name: the request's, else one from
        // generateSprintName (an LLM call of up to 30 s when a naming member
        // is configured). Resolved HERE, before the stale-holder release and
        // the overlap guards, so nothing slow sits between the guards and the
        // ledger claim (launch() holds no lock; a slow step there would widen
        // the window in which two overlapping launches both pass the guard).
        // A launch refused below pays at most one cheap prompt.
        const name = requestedName ?? (apply && !found.refusal ? await defaultNameFor(issueIds, union) : undefined);
        // apra-fleet-ymf.1: issueRoots is the SPLIT array of individual ids
        // (never the raw comma-joined string) -- the same shape the CLI path
        // already feeds runner.js's targetIssues, and what the ledger schema,
        // history.latestForIssueRoot(), and the eft.5.3 issue-scope overlap
        // guard all expect: one root id per array entry, not one entry
        // holding every root joined together.
        const issueRoots = issuesKnown ? issueIds : [];

        // apra-fleet-gey.2 (extended by ymf.1 for multi-root requests): gate
        // this relaunch on the prior incarnation's terminal record, BEFORE
        // the member-overlap guard/spawn -- a deterministic, unaddressed
        // prior failure (e.g. the engine's own BEADS_SYNC_CONFLICT, or a
        // gey.1 LAUNCH_FAILED fast-exit) will almost certainly recur on an
        // identical relaunch, so there is no reason to burn a
        // spawn/reservation attempt re-hitting it. Checked per-root (in
        // request order) since a multi-root request's ledger history is keyed
        // by INDIVIDUAL root ids, not the joined string -- the first root
        // with a deterministic prior terminal record gates the whole launch.
        // The request's `overrideRelaunchGate: true` is the documented,
        // explicit escape hatch -- never a silent bypass.
        let priorTerminal;
        let priorTerminalRoot;
        if (typeof history.latestForIssueRoot === 'function') {
            for (const root of issueRoots) {
                let found = history.latestForIssueRoot(root);
                // A failed start by a cloud order never gates a local start:
                // look past it, to what this gate judged before that order.
                for (const past = new Set(); !order && found && isDeterministicTerminalReason(found) && isOrderSprint(found.sprintId);) {
                    past.add(found.sprintId);
                    found = history.latestForIssueRoot(root, past);
                }
                if (found && isDeterministicTerminalReason(found)) {
                    priorTerminal = found;
                    priorTerminalRoot = root;
                    break;
                }
            }
        }
        if (priorTerminal && body.overrideRelaunchGate !== true) {
            const namedReason = priorTerminal.terminalReason ?? priorTerminal.reason ?? priorTerminal.event;
            refuse('relaunch_gate', new ApiError(
                409,
                `relaunch of '${priorTerminalRoot}' refused: its prior incarnation ('${priorTerminal.sprintId}') ended with ` +
                `'${namedReason}', which is treated as deterministic and unaddressed -- pass ` +
                `overrideRelaunchGate: true to relaunch anyway.`,
                'issue',
            ));
        }

        // Backlog hard pin, part 3: checked AFTER resolveBacklogRoleAlias, so
        // the resolved `roleMap.backlog` already carries a deprecated
        // `orchestrator` alias. Absent -> injected into the map the child
        // actually receives (forwardRoleMap when set, else the resolved map);
        // naming any other member -> 400. The pinned member is unreservable,
        // so it stays out of `union` exactly as before.
        let childRoleMap = forwardRoleMap ?? roleMap;
        if (pinnedBacklogName) {
            const raw = roleMap && typeof roleMap === 'object' ? roleMap[ROLE_BACKLOG] : undefined;
            const requested = (Array.isArray(raw) ? raw : (raw === undefined || raw === null ? [] : [raw]))
                .filter((m) => typeof m === 'string' && m.trim().length > 0)
                .map((m) => m.trim());
            if (requested.length === 0) {
                childRoleMap = { ...(childRoleMap && typeof childRoleMap === 'object' ? childRoleMap : {}), [ROLE_BACKLOG]: [pinnedBacklogName] };
            } else if (requested.some((m) => m !== pinnedBacklogName)) {
                // Name the key the caller actually sent: the deprecated
                // alias is folded into `backlog` by now.
                const sentAlias = Boolean(forwardRoleMap && typeof forwardRoleMap === 'object'
                    && forwardRoleMap[ROLE_BACKLOG_ALIAS] !== undefined && forwardRoleMap[ROLE_BACKLOG] === undefined);
                const keyName = sentAlias ? `roleMap.${ROLE_BACKLOG_ALIAS} (the deprecated alias of roleMap.backlog)` : 'roleMap.backlog';
                refuse('backlog_member_mismatch', new ApiError(
                    400,
                    `[Arg Contract] ${keyName} must be this supervisor's backlog member '${pinnedBacklogName}' (or omitted, ` +
                    `which assigns it automatically); got [${requested.join(', ')}].`,
                    'roleMap',
                ));
            }
        }

        // tierFallback=fail: refuse a launch this supervisor can already see is
        // impossible -- a fixed role whose member does not declare the tier
        // the policy pins it to. 400 on tierOverrides, like a bad override
        // value. Same role -> member rule as the engine. Doer tiers need the
        // plan, so the engine checks them after planning. An unread member
        // list is not checked here: the engine refuses that launch itself.
        if (membersListRaw !== undefined && !fleetMembersUnavailableReason(membersListRaw)) {
            const tierRoleMap = pinnedBacklogName && !(roleMap && Array.isArray(roleMap[ROLE_BACKLOG]) && roleMap[ROLE_BACKLOG].length > 0)
                ? { ...(roleMap && typeof roleMap === 'object' ? roleMap : {}), [ROLE_BACKLOG]: [pinnedBacklogName] }
                : roleMap;
            const { unserved, served } = launchTierRefusals({
                policy: resolveTierPolicy(tierPolicy, tierOverrides),
                members,
                roleMap: tierRoleMap,
                membersList: membersListRaw,
            });
            if (unserved.length > 0) {
                const parts = unserved.map(({ role, tier, members: on }) =>
                    `role '${role}' runs at tier '${tier}', which ${on.map((m) => `member '${m}' (serves ${served(m).join(', ')})`).join(', ')} does not serve`);
                refuse('tier_not_served', new ApiError(
                    400,
                    `[Arg Contract] tierOverrides.tierFallback is "fail" and ${parts.join('; ')}. ` +
                    'Add the tier to that member\'s model_tiers, assign a member that serves it to the role, or use tierFallback "up" or "down".',
                    'tierOverrides',
                ));
            }
        }

        // Unpushed-beads preflight: a launch while the supervisor's beads clone
        // holds changes the Dolt remote lacks makes the target member plan from
        // stale scope. Definitely unpushed -> 409 with the remedy; inconclusive
        // -> proceed with one loud warning. Runs before any reservation/spawn.
        let beadsPushWarning = null;
        if (beadsPushedRead) {
            // The launch waits for the answer; a check (or a launch that is
            // refused already) only as long as its budget.
            const outcome = apply && !found.refusal ? await beadsPushedRead : await withinBudget(beadsPushedRead, apply ? LAUNCH_CHECK_BUDGET_MS : CHECK_ONLY_BUDGET_MS);
            if (outcome && outcome.pending === true) {
                refuse('beads_not_pushed', new ApiError(409, unpushedBeadsMessage(), 'beads'));
            } else if (!outcome || outcome.pending !== false) {
                beadsPushWarning = `could not verify that the local beads clone is pushed (${(outcome && outcome.why) || 'unknown reason'}); launching anyway -- if scope looks stale on the target member, in the supervisor's beads folder ${UNPUSHED_BEADS_REMEDY}.`;
                console.warn(`[supervisor] WARNING: ${beadsPushWarning}`);
                warnOf('beads_push_unverified', beadsPushWarning);
            }
        }

        let beadsSizeWarning = null;
        if (beadsSizeHandle) {
            try {
                beadsSizeWarning = beadsSizeHandle.getWarning() || null;
            } catch (err) {
                beadsSizeWarning = `beads database size check failed: ${(err && err.message) || err}`;
            }
            if (beadsSizeWarning) warnOf('beads_size', beadsSizeWarning);
        }

        // Awaited before the reservation guards: nothing slow may sit between
        // those and the ledger claim.
        const probed = probing ? await probing : [];
        const acting = apply && !found.refusal;

        // Stale server-side reservations: a requested member whose fleet-server
        // holder is not a ledger sprint is released ONLY when the stale-holder
        // rule (isProvablyDeadHolder) proves that holder dead; otherwise the
        // overlap guard below keeps the 409 and names the recovery. A ledger
        // holder (a live sprint of this supervisor) is never touched here.
        const staleReleased = await releaseProvablyDeadHolders(union, membersListRaw, { dryRun: !acting });
        for (const r of staleReleased) {
            findings.push(finding('warning', 'stale_reservation', `Member '${r.member}' is still reserved by sprint '${r.holder}', which has ended. The launch releases it.`, r.member));
        }
        const guardMembersList = staleReleased.length > 0
            ? withoutReleasedHolders(membersListRaw, staleReleased)
            : membersListRaw;

        // eft.5.2 seam: reject overlapping launches (409) BEFORE spawning a child.
        let itemsJudged = false;
        if (acting) {
            try {
                await beforeLaunch({ members: union, issueRoots, membersList: guardMembersList });
                itemsJudged = true;
                const rows = beadsSnapshot && beadsSnapshot().rows;
                // beforeLaunch has just read these rows from the tracker.
                if (Array.isArray(rows)) probed.push(...checkItemsOpen({ rows, fresh: true, issueRoots }));
            } catch (err) {
                if (!(err instanceof ApiError)) throw err;
                refuse(overlapCode(err), err);
            }
        }
        if (!acting || found.refusal) {
            // The guard stops at its first conflict (or must not run at all):
            // list the other axis from what is already known.
            const known = new Set(findings.map((f) => f.code));
            const rest = [];
            try {
                await defaultMemberOverlapGuard(ledger)({ members: union, membersList: guardMembersList });
            } catch (err) {
                if (!(err instanceof ApiError)) throw err;
                rest.push(finding('error', 'member_in_use', err.message));
            }
            if (!itemsJudged && beadsSnapshot && issueRoots.length > 0) {
                rest.push(...await previewItems({ snapshot: beadsSnapshot(), ledger, issueRoots }));
            }
            findings.push(...rest.filter((f) => !known.has(f.code)));
        }

        findings.push(...probed);
        if (!apply) return { findings };
        const surprises = probed.filter((f) => f.level === 'error');
        if (!found.refusal && surprises.length > 0) {
            found.refusal = new ApiError(409, `the sprint set-up check found ${surprises.length} problem(s) that would stop this sprint: ${surprises.map((f) => f.sentence).join(' | ')}`);
        }
        if (found.refusal) throwRefusal();
        return {
            findings, probeWarnings: probed.filter((f) => !QUIET_CODES.has(f.code)).map((f) => f.sentence),
            issue, issueRoots, branch, base, members, union, name, childRoleMap, skipRegression, kbDemotionLoop, kb, tierPolicy, tierOverrides, decisionNotify,
            aliasWarnings, beadsPushWarning, beadsSizeWarning, staleReleased,
        };
    }

    // -- POST /api/sprints/check : the set-up check alone ----------------------
    async function checkSetup(body = {}, opts = {}) {
        const { findings } = await prepareLaunch(body, { apply: false, order: opts.order === true });
        return { ok: !findings.some((f) => f.level === 'error'), findings, notes: [...CHECK_NOTES] };
    }

    // -- POST /api/sprints : validated, goal-forwarding launch ----------------
    async function launch(body = {}, opts = {}) {
        // A cloud order that only waits for a member or an item may still start:
        // cloud-orders.mjs sends the message when the order is given up.
        const reportRefused = (err, sprintId) => {
            const report = (error = err) => notices?.launchFailed({ request: body, sprintId, orderSprintId: opts?.sprintId, error });
            if (opts?.onWaiting && isInUse(err)) opts.onWaiting(report);
            else report();
        };
        let prepared;
        try {
            prepared = await prepareLaunch(body, { apply: true, order: opts?.order === true });
        } catch (err) {
            reportRefused(err);
            throw err;
        }
        const {
            findings, probeWarnings, issue, issueRoots, branch, base, members, union, name, childRoleMap, skipRegression, kbDemotionLoop, kb, tierPolicy, tierOverrides, decisionNotify,
            aliasWarnings, beadsPushWarning, beadsSizeWarning, staleReleased,
        } = prepared;
        const notifyConfig = notices ? notices.launchConfig(decisionNotify) : null;

        // apra-fleet-k7b.1: generate the sprintId BEFORE spawning (not after,
        // as before) so it can be forwarded into the child's own argv as
        // --run-id (buildSprintArgv) -- the SAME incarnation-unique id this
        // ledger reservation uses, so the engine's run-state and the ledger
        // agree on one identity for this launch instead of the child falling
        // back to reusing the (relaunch-shared) branch name.
        // A cloud order brings its own id, the same one every time it is asked.
        const sprintId = opts?.sprintId ?? generateSprintId(issue);

        // Forward the per-request goal straight into the child argv (buildSprintArgv
        // pushes `--goal <goal>` when goal !== undefined).
        const spawnOpts = {
            issue,
            members: members.join(','),
            branch,
            base,
            goal: body.goal,
            maxCycles: body.maxCycles,
            allowMissingMembers: body.allowMissingMembers,
            requirementsFile: body.requirementsFile,
            roleMap: childRoleMap,
            budget: body.budget,
            dispatchTimeoutS: body.dispatchTimeoutS,
            runId: sprintId,
            ...(beadsSizeWarning ? { logPreamble: [`WARNING: ${beadsSizeWarning}`] } : {}),
            skipRegression,
            kbDemotionLoop,
            kb,
            tierPolicy,
            tierOverrides: tierOverrides === undefined ? undefined : JSON.stringify(tierOverrides),
            decisionNotify,
            ...(name ? { sprintName: name } : {}),
        };
        const reservation = {
            members: union,
            issueRoots,
            branch,
            base,
            goal: body.goal ?? null,
            // GET /api/sprints reports it as maxCycles (null when omitted).
            ...(body.maxCycles !== undefined ? { maxCycles: body.maxCycles } : {}),
            // GET /api/sprints reports it as dispatchTimeoutS (null when omitted).
            ...(body.dispatchTimeoutS !== undefined ? { dispatchTimeoutS: body.dispatchTimeoutS } : {}),
            tierPolicy,
            tierOverrides: tierOverrides ?? null,
            // Which .beads this supervisor resolved at launch time (see
            // beads-identity.mjs) -- the same identity the child received as
            // --expect-beads, recorded so the dashboard can show it per row.
            beads: beadsSummaryForLaunch(),
            // docs/supervisor-auth.md audit: the caller who launched it.
            ...(opts && opts.actor ? { launchedBy: opts.actor } : {}),
            // The human-readable name (absent on entries that predate it).
            ...(name ? { name } : {}),
            // The spawner tells every child that the supervisor reports how it
            // ends; a restarted supervisor needs to know that, and where to send.
            supervised: true,
            ...(notifyConfig ? { decisionNotify: notifyConfig } : {}),
        };
        // Only for a cloud order (cloud-orders.mjs): written down before the spawn.
        try {
            if (opts?.beforeSpawn) await opts.beforeSpawn(reservation);
        } catch (err) {
            // `stopped`: an operator stopped the run before its start. Never reported.
            if (!err || err.code !== 'stopped') reportRefused(err, sprintId);
            throw err;
        }
        let spawned;
        try {
            spawned = await spawner.spawnSprint(spawnOpts);
        } catch (err) {
            notices?.launchFailed({ request: body, sprintId, orderSprintId: opts?.sprintId, error: err, logPath: err && err.logPath });
            if (err instanceof ApiError) throw err;
            // Name the failing step and the underlying cause (code + message,
            // e.g. an ENOENT on the log path) instead of letting the generic
            // 'internal supervisor error' 500 hide it.
            const code = err && err.code ? `${err.code}: ` : '';
            const detail = err && err.message ? err.message : String(err);
            console.error(`[supervisor] launch of '${sprintId}' failed at step 'spawn sprint child':`, err && err.stack ? err.stack : err);
            throw new ApiError(500, `sprint launch failed at step 'spawn sprint child': ${code}${detail}`);
        }
        // The process runs, but without a reservation no watchdog pass meets its
        // end, and it sends nothing itself: this is the only message about it. A
        // cloud order may still get its reservation back, so cloud-orders.mjs
        // decides (`onUnreserved`) whether the message goes out.
        const reportUnreserved = (err) => {
            const report = () => notices?.launchFailed({ request: body, sprintId, orderSprintId: opts?.sprintId, error: err, logPath: spawned.logPath, startedPid: spawned.pid });
            if (opts?.onUnreserved) opts.onUnreserved(report);
            else report();
        };
        try {
            if (opts?.afterSpawn) await opts.afterSpawn(spawned);
        } catch (err) {
            reportUnreserved(err);
            throw err;
        }
        // apra-fleet-gey.2: best-effort stale-process detection -- compare
        // the build this supervisor process STAMPED at startup against
        // what's on disk RIGHT NOW. A mismatch means code changed after this
        // process started (the apra-fleet-bnb-e828ded6 incident: a relaunch
        // re-hit an already-fixed-on-disk bug because it ran against the
        // stale pre-fix process) -- reported here, never blocking, since the
        // launch itself is not wrong, only worth a supervisor restart first.
        const currentBuildVersion = getBuildVersion();
        const buildVersionWarning = (stampedBuildVersion != null && currentBuildVersion != null && stampedBuildVersion !== currentBuildVersion)
            ? `running supervisor build (${stampedBuildVersion}) differs from the on-disk build (${currentBuildVersion}) -- ` +
              `if code changed after this process started, restart the supervisor before relying on this relaunch.`
            : null;
        // apra-fleet-3i3.2: persist enough launch metadata (branch/base/goal,
        // alongside the two reservation axes already claimed here) that a
        // future Restart control can reconstruct this exact POST /api/sprints
        // request without operator re-entry. `goal` normalizes `undefined`
        // (the "no goal supplied" case validateLaunchRequest/buildSprintArgv
        // already treat as omitted) to `null`, matching how the ledger treats
        // a pre-existing entry that predates this field.
        // apra-fleet-ou7.1: spawner.spawnSprint() always opens a per-sprint
        // raw stdout/stderr log file before spawning -- record its path on
        // the SAME claim() call that sets childPid, so a dashboard/consumer
        // reading the ledger can find it for a live OR crashed sprint alike.
        // apra-fleet-k7b.2: also record the launch branch on the reservation --
        // hasTerminalState()'s legacy fallback needs it as a lookup key for
        // reservations claimed before k7b.1's run-id plumbing shipped.
        try {
            await ledger.claim(sprintId, {
                ...reservation,
                childPid: spawned.pid,
                logPath: spawned.logPath,
            });
        } catch (err) {
            reportUnreserved(err);
            throw err;
        }
        notices?.launchSucceeded?.({ request: body });

        return {
            sprintId,
            name: name ?? null,
            pid: spawned.pid,
            port: spawned.port,
            logPath: spawned.logPath,
            issueRoots,
            members: union,
            goal: body.goal ?? null,
            tierPolicy,
            tierOverrides: tierOverrides ?? null,
            buildVersionWarning,
            ...(beadsPushWarning ? { beadsPushWarning } : {}),
            ...(beadsSizeWarning ? { beadsSizeWarning } : {}),
            warnings: [...aliasWarnings, ...(beadsPushWarning ? [beadsPushWarning] : []), ...(beadsSizeWarning ? [beadsSizeWarning] : []), ...probeWarnings],
            findings,
            ...(staleReleased.length > 0 ? { staleReservationsReleased: staleReleased } : {}),
        };
    }

    /**
     * Release each requested member's fleet-server reservation whose holder
     * the stale-holder rule proves dead. Needs both the member list read and
     * the injected releaseMemberReservation; without either nothing is
     * released (the overlap guard then reports the holder). Each release is
     * conditional on the holder (action "release" with sprint_id = holder), so
     * a member another sprint re-reserved in between is never cleared.
     * `dryRun` lists what would be released and releases nothing.
     * @returns {Promise<Array<{ member: string, holder: string, event: string }>>}
     */
    async function releaseProvablyDeadHolders(union, raw, { dryRun = false } = {}) {
        if (!releaseMemberReservation || raw === undefined) return [];
        const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.members) ? raw.members : []);
        const wanted = new Set(union);
        const released = [];
        for (const m of list) {
            if (!m || typeof m !== 'object' || !m.name || !m.reservedBy || m.unreservable) continue;
            if (!wanted.has(m.name)) continue;
            const verdict = isProvablyDeadHolder(m.reservedBy, ledger, history);
            if (!verdict.dead) continue;
            if (dryRun) {
                released.push({ member: m.name, holder: m.reservedBy, event: verdict.event });
                continue;
            }
            let out;
            try {
                // eslint-disable-next-line no-await-in-loop -- one fleet call per member, serialized.
                out = await releaseMemberReservation({ member: m.name, holder: m.reservedBy });
            } catch (err) {
                out = { ok: false, error: err && err.message ? err.message : String(err) };
            }
            if (out && out.ok) {
                console.warn(`[supervisor] STALE RESERVATION RELEASED: member '${m.name}' was held on the fleet server by '${m.reservedBy}', which this supervisor's history records as ended ('${verdict.event}') and which holds no ledger entry.`);
                released.push({ member: m.name, holder: m.reservedBy, event: verdict.event });
            } else {
                console.error(`[supervisor] could not release stale reservation of member '${m.name}' held by '${m.reservedBy}': ${(out && out.error) || 'unknown error'}`);
            }
        }
        return released;
    }

    // Additive list-row fields for a sprint that already reached a terminal
    // state (it can still hold a ledger row in the post-terminal linger window):
    // `verdict`, and `prNotOpened { reason }` only when the branch was pushed
    // but the PR was skipped. The persisted terminal run-state is the source;
    // the FINISHED history event is the fallback. A sprint still running (or
    // whose PR opened) gets no marker. Never throws.
    function terminalListFields(r, st) {
        try {
            let info = null;
            if (st && typeof st === 'object') {
                info = terminalInfoFromState(st);
            } else {
                const fin = history.forSprint(r.sprintId).filter((e) => e.event === HISTORY_EVENTS.FINISHED).pop();
                if (fin) info = terminalInfoFromHistory(fin);
            }
            if (!info) return {};
            return {
                ...(info.verdict ? { verdict: info.verdict } : {}),
                ...(info.prNotOpened ? { prNotOpened: info.prNotOpened } : {}),
            };
        } catch {
            return {};
        }
    }

    // -- GET /api/sprints : every live sprint ---------------------------------
    // Each row carries the same top-level summary fields as GET
    // /api/sprints/:id (sprint-summary.mjs), pulled concurrently from each
    // child's GET /state?summary=1 (or the persisted terminal state). A child
    // that cannot be reached leaves its run fields null; the row stays.
    async function listSprints() {
        const freshness = ledger.getScopeFreshness();
        const sprints = await Promise.all(ledger.list().map(async (r) => {
            let st = null;
            try { st = hasTerminalState(r.sprintId, r.branch ?? null, r.reservedAt); } catch { st = null; }
            const port = resolvePort(r.childPid ?? null) ?? null;
            let runSummary = null;
            if (st && typeof st === 'object') {
                runSummary = runSummaryFromState(st);
            } else if (port != null) {
                try { runSummary = await proxySummary(port, { timeoutMs: LIST_SUMMARY_TIMEOUT_MS }); } catch { runSummary = null; }
            }
            return {
                ...buildSprintSummary({ sprintId: r.sprintId, live: !st && port != null, runSummary, reservation: r }),
                sprintId: r.sprintId,
                members: r.members,
                issueRoots: r.issueRoots,
                childPid: r.childPid ?? null,
                tierPolicy: r.tierPolicy ?? null,
                tierOverrides: r.tierOverrides ?? null,
                port,
                ...terminalListFields(r, st),
            };
        }));
        return { sprints, scopeFreshness: freshness };
    }

    // -- GET /api/sprints/:id : live child state, else history ----------------
    // Response: the stable summary (sprint-summary.mjs) plus the pre-existing
    // fields, including the live child's state tree resolved by
    // resolveChildState(); no lean ref marker or string table anywhere.
    // GET ?full=1 is accepted by the route and returns the same response.
    // Additive terminal fields from a persisted terminal run state: `analysis`
    // ({ text, generatedAt } from the sprint-analysis extension namespace, null
    // for older runs) and `result` (the run's verdict/status/notes). A stopped
    // run adds `stop`: per member what became of its prompt, and `notEnded`.
    function terminalAnalysisFields(st) {
        if (!st || typeof st !== 'object') return {};
        const ns = st.extensions && typeof st.extensions === 'object' ? st.extensions['sprint-analysis'] : null;
        const analysis = ns && typeof ns === 'object' && typeof ns.text === 'string'
            ? { text: ns.text, generatedAt: ns.generatedAt ?? null }
            : null;
        const res = st.result && typeof st.result === 'object' ? st.result : null;
        const stop = stopResultFromState(st);
        return { analysis, result: res ? { ...res } : null, ...(stop ? { stop } : {}) };
    }

    async function getSprint(id) {
        const reservation = ledger.get(id);
        if (reservation) {
            // apra-fleet-2l4.1: check FIRST whether the engine has already
            // persisted a terminal run-state for this sprint (old_runs/
            // <runId>.json) -- independent of PID liveness, so a child in its
            // post-terminal dashboard-linger window (OS process still alive,
            // but its embedded HTTP viewer server has already closed) is
            // reported cleanly here instead of proxying into a closed port
            // and surfacing a raw ECONNREFUSED-derived 500.
            const terminalState = hasTerminalState(id, reservation.branch ?? null, reservation.reservedAt);
            if (terminalState) {
                // Lift the run's own terminal status + warnings (e.g.
                // success-with-warnings when the PR was skipped for an auth
                // failure) so consumers need not dig through state.result.
                const res = terminalState && typeof terminalState === 'object' ? terminalState.result : null;
                const resultStatus = res && typeof res === 'object' && typeof res.status === 'string' ? res.status : null;
                const warnings = res && typeof res === 'object' && Array.isArray(res.warnings) ? res.warnings : [];
                return {
                    ...buildSprintSummary({ sprintId: id, live: false, runSummary: runSummaryFromState(terminalState), reservation }),
                    sprintId: id, live: false, terminal: true, state: terminalState,
                    ...terminalAnalysisFields(terminalState),
                    ...(resultStatus ? { resultStatus } : {}),
                    ...(warnings.length > 0 ? { warnings } : {}),
                };
            }
            const port = resolvePort(reservation.childPid ?? null);
            if (port != null) {
                // `state` stays in the default response (a documented,
                // required field before the summary existed), resolved so it
                // never carries a lean ref marker or the _strings table.
                let runSummary;
                let rawState;
                try {
                    [runSummary, rawState] = await Promise.all([proxySummary(port), proxyState(port)]);
                } catch (err) {
                    // The child did not answer: a clear 504 (timed out) or
                    // 502 (unreachable), never a bare 500.
                    const msg = err && err.message ? err.message : String(err);
                    if (/timed out|ETIMEDOUT/i.test(msg)) throw new ApiError(504, `sprint '${id}' child did not answer in time (${msg}); its process may be suspended or overloaded`);
                    throw new ApiError(502, `sprint '${id}' child could not be reached (${msg})`);
                }
                // pendingDecisions (full, untruncated) and the run state while
                // paused for a decision, lifted from the child's decisions summary.
                const { pendingDecisions, decisionState } = decisionsFromChildState({ summary: runSummary });
                return {
                    ...buildSprintSummary({ sprintId: id, live: true, runSummary, reservation }),
                    sprintId: id, live: true, state: resolveChildState(rawState), pendingDecisions,
                    ...(decisionState ? { decisionState } : {}),
                    ...(decisionState === 'paused-awaiting-decision' ? { runState: decisionState } : {}),
                };
            }
        }
        // Not live (finished/gone, or port unknown): return the historical record.
        const latest = history.latestFor(id);
        if (latest) {
            // Lift the FINISHED event's resultStatus + warnings (e.g. PR skipped
            // for auth failure) so they stay visible after the reservation release.
            const events = history.forSprint(id);
            const fin = events.filter((e) => e.event === HISTORY_EVENTS.FINISHED).pop();
            const warnings = fin && Array.isArray(fin.warnings) ? fin.warnings : [];
            // The persisted terminal state outlives the ledger release: read it
            // by run id (the sprint id) for analysis + result.
            let persisted = null;
            try { persisted = hasTerminalState(id, reservation?.branch ?? null, reservation?.reservedAt); } catch { persisted = null; }
            return {
                // The run fields (cost, tokens, phase, times) come from the
                // persisted terminal state, as while the reservation was
                // held; without one, the cost/tokens the FINISHED event
                // recorded (null for an older record). status is the latest
                // history event's name.
                ...buildSprintSummary({ sprintId: id, live: false, runSummary: runSummaryFromState(persisted) ?? runSummaryFromHistoryEvent(fin), reservation, status: latest.event ?? null, name: events.map((e) => e.name).filter((n) => typeof n === 'string' && n).pop() ?? null }),
                sprintId: id, live: false, history: events, latest,
                // A killed sprint has its stop result only here.
                ...(latest.stop ? { stop: latest.stop } : {}),
                ...terminalAnalysisFields(persisted),
                ...(fin && fin.resultStatus ? { resultStatus: fin.resultStatus } : {}),
                ...(warnings.length > 0 ? { warnings } : {}),
            };
        }
        throw new ApiError(404, `no sprint '${id}' is live or in history`);
    }

    // -- POST /api/sprints/:id/stop : proxy the child's /stop -----------------
    async function stopSprint(id, opts = {}) {
        const reservation = ledger.get(id);
        if (!reservation) {
            throw new ApiError(404, `no live sprint '${id}' to stop`);
        }
        // apra-fleet-2l4.1: same terminal-state check as getSprint() above,
        // BEFORE resolving/proxying the child's viewer port -- a persisted
        // terminal run-state means there is genuinely nothing left to stop,
        // even while the child's OS process is still alive in its
        // post-terminal dashboard-linger window. Returns a clean no-op
        // success instead of a doomed proxyStop() call against an
        // already-closed port (previously surfaced as a raw 500
        // ECONNREFUSED -- apra-fleet-2l4).
        const terminalState = hasTerminalState(id, reservation.branch ?? null, reservation.reservedAt);
        if (terminalState) {
            return { sprintId: id, status: 'already-terminal', child: null };
        }
        const port = resolvePort(reservation.childPid ?? null);
        if (port == null) {
            throw new ApiError(409, `sprint '${id}' has no reachable child (port unknown)`);
        }
        const result = await proxyStop(port);
        // docs/supervisor-auth.md audit: who asked it to stop. Best-effort --
        // the stop itself already went through.
        if (opts && opts.actor && typeof ledger.recordStop === 'function') {
            try { await ledger.recordStop(id, opts.actor); } catch (err) { console.error(`[supervisor] recording stoppedBy for '${id}' failed:`, err && err.message ? err.message : err); }
        }
        return { sprintId: id, status: 'stopping', child: result ?? null };
    }

    // -- POST /api/sprints/:id/decisions/:decisionId : answer a decision -------
    async function answerDecision(id, decisionId, body) {
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new ApiError(400, 'request body must be a JSON object', 'body');
        }
        if (typeof body.answer !== 'string' || !body.answer.trim()) {
            throw new ApiError(400, 'answer is required (a non-empty string)', 'answer');
        }
        if (body.answer.length > DECISION_ANSWER_MAX_CHARS) {
            throw new ApiError(400, `answer is longer than ${DECISION_ANSWER_MAX_CHARS} characters`, 'answer');
        }
        const reservation = ledger.get(id);
        if (!reservation) throw new ApiError(404, `no live sprint '${id}'`);
        const port = resolvePort(reservation.childPid ?? null);
        if (port == null) throw new ApiError(409, `sprint '${id}' has no reachable child (port unknown)`);
        let out;
        try {
            out = await proxyAction(port, 'decisions', 'answer', { decisionId, answer: body.answer });
        } catch (err) {
            // Transport failure: the child may already have recorded the answer.
            const msg = err && err.message ? err.message : String(err);
            const check = `the answer may already be recorded; check GET /api/sprints/${id} pendingDecisions before retrying`;
            if (/timed out|ETIMEDOUT/i.test(msg)) throw new ApiError(504, `decision answer timed out waiting for the sprint child (${msg}); ${check}`);
            throw new ApiError(502, `decision answer could not reach the sprint child (${msg}); ${check}`);
        }
        if (out.statusCode === 404) throw new ApiError(404, `no pending decision '${decisionId}' in sprint '${id}'`);
        if (out.statusCode === 400) throw new ApiError(400, (out.body && out.body.error) || 'bad decision answer', 'answer');
        if (out.statusCode !== 200) throw new ApiError(409, (out.body && out.body.error) || `decision answer failed (${out.statusCode})`);
        return { sprintId: id, decisionId, status: (out.body && out.body.status) || 'recorded', released: (out.body && out.body.released) || [] };
    }

    return {
        name: 'sprint-controller',
        answerDecision,
        members,
        backlog,
        checkSetup,
        launch,
        listSprints,
        getSprint,
        stopSprint,
    };
}

/**
 * Register the six operator endpoints against a supervisor (server.mjs). Each
 * handler maps an ApiError to its status (naming the bad field on a 400) and
 * lets any other error bubble to the supervisor's 500 isolation wrapper.
 *
 * @param {{ route: (method: string, path: string, handler: Function) => void }} supervisor
 * @param {ReturnType<typeof createSprintController>} controller
 */
export function registerSprintRoutes(supervisor, controller) {
    const onApiError = (res, err) => {
        if (err instanceof ApiError) {
            const payload = { error: err.message };
            if (err.field) payload.field = err.field;
            if (err.findings) payload.findings = err.findings;
            sendJson(res, err.status, payload);
            return true;
        }
        return false;
    };

    supervisor.route('GET', '/api/members', async (req, res) => {
        sendJson(res, 200, await controller.members());
    });

    supervisor.route('GET', '/api/backlog', async (req, res) => {
        sendJson(res, 200, await controller.backlog());
    });

    supervisor.route('POST', '/api/sprints', async (req, res, ctx) => {
        const body = (await readJsonBody(req)) ?? {};
        const actor = ctx?.auth?.actor;
        try {
            sendJson(res, 201, await controller.launch(body, actor ? { actor } : undefined));
        } catch (err) {
            if (!onApiError(res, err)) throw err;
        }
    });

    supervisor.route('POST', '/api/sprints/check', async (req, res) => {
        sendJson(res, 200, await controller.checkSetup((await readJsonBody(req)) ?? {}));
    });

    supervisor.route('GET', '/api/sprints', async (req, res) => {
        sendJson(res, 200, await controller.listSprints());
    });

    supervisor.route('GET', '/api/sprints/:id', async (req, res, ctx) => {
        try {
            // ?full=1 (or full=true) is accepted and ignored: the live state
            // tree is always returned, resolved.
            sendJson(res, 200, await controller.getSprint(ctx.params.id));
        } catch (err) {
            if (!onApiError(res, err)) throw err;
        }
    });

    supervisor.route('POST', '/api/sprints/:id/decisions/:decisionId', async (req, res, ctx) => {
        const body = (await readJsonBody(req)) ?? {};
        try {
            sendJson(res, 200, await controller.answerDecision(ctx.params.id, ctx.params.decisionId, body));
        } catch (err) {
            if (!onApiError(res, err)) throw err;
        }
    });

    supervisor.route('POST', '/api/sprints/:id/stop', async (req, res, ctx) => {
        try {
            const actor = ctx?.auth?.actor;
            sendJson(res, 200, await controller.stopSprint(ctx.params.id, actor ? { actor } : undefined));
        } catch (err) {
            if (!onApiError(res, err)) throw err;
        }
    });
}
