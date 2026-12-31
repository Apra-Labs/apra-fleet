// =============================================================================
// fleet-sprint supervisor -- Launch Sprint: selection tray + launch wizard
// (apra-fleet-eft.6.3, redesigned in apra-fleet-hatw)
// =============================================================================
//
// The index page (GET /, dashboard.mjs) renders this module's markup after
// the Backlog table, in the Backlog tab:
//
//   * a SELECTION TRAY, sticky at the bottom of the Backlog panel: how many
//     beads are ticked and which, "Select all shown" / "Clear", and the one
//     call to action, "Launch sprint (N)", enabled only with N >= 1;
//   * a LAUNCH WIZARD (a modal <dialog>) the call to action opens, in four
//     steps: 1 Review scope, 2 Members and roles, 3 Details, 4 Confirm.
//
// Launching POSTs to POST /api/sprints (api.mjs) -- the SAME validated launch
// endpoint the CLI uses. The page validates as the server does (the very
// same validator functions, embedded -- see below) so most mistakes are
// caught on the step that owns the field, but the server stays the
// authority: its 400/409 answers are shown verbatim, with a button back to
// the step that fixes them.
//
// MULTI-ROOT LAUNCH: POST /api/sprints accepts the same comma-separated
// multi-root `issue` as the CLI's `--issue` flag. The Backlog tree is a true
// multi-select (ticking a parent also ticks its visible children), and the
// wizard sends EVERY selected bead as one comma-joined `issue`, de-duplicated
// in selection order. Overlapping roots are harmless -- the engine's scope is
// the union of every root's subtree (beads-scope.mjs discoverScope) -- and
// step 1 says so.
//
// SPRINT NAME: an optional human-readable `name` (validateSprintName, the
// same check the CLI's --sprint-name gets). Step 3 pre-fills a default from
// the selected beads' titles (sprint-name.mjs defaultSprintName) and derives
// the branch from it (branchFromName) until the operator edits either field.
//
// TESTABLE WITHOUT A DOM: buildLaunchRequestBody(), formatLaunchError(),
// summarizeScope(), fieldStep() and classifyLaunchProgress() are plain,
// side-effect-free functions -- unit-testable directly from Node -- and are
// ALSO embedded verbatim into the page's <script> via `.toString()`, together
// with the server-side validators they call, so the code under test is the
// code the browser runs. The browser behaviour itself (launchWizardClient) is
// a real function embedded the same way, never a template string.
//
// MEMBERS ARE FETCHED CLIENT-SIDE (GET /api/members) each time the wizard
// opens: reservations change while the page is open, and this keeps
// renderLaunchFormHtml() a pure, dependency-free function.
//
// FORWARDED PATH PREFIX (docs/supervisor-auth.md): every URL in the client
// code is a quoted root-absolute string ('/api/sprints', '/sprints/' + id +
// '/live'), which base-path.mjs's rewriter re-roots under the prefix.
// =============================================================================

import { escapeHtml } from '@apralabs/apra-fleet-workflow/viewer/html-utils';
import { ROLES } from '../../fleet-sprint/contracts.mjs';
import {
    BRANCH_NAME_PATTERN, SPRINT_NAME_MAX_LENGTH,
    validateBranchName, normalizeBranchForCompare, validateBranchPair,
    validateMaxCycles, validateBudget, validateSprintName,
} from '../../fleet-sprint/sprint-args.mjs';
import { toPrintableAscii, defaultSprintName, slugForBranch, branchFromName } from './sprint-name.mjs';

/**
 * The goal selector offers EXACTLY these three values (acceptance criterion).
 * MUST be slash-separated to match runner.js's GOAL_PATTERN
 * (`/^P[1-3](\/P[1-3]){0,2}$/`) -- api.mjs forwards this string verbatim into
 * the launched child's `--goal` argv with no server-side reformatting, so a
 * '+'-joined value here fails the child's own Arg Contract check instantly.
 */
export const GOAL_OPTIONS = Object.freeze(['P1', 'P1/P2', 'P1/P2/P3']);

/** The goal the wizard pre-selects: the engine's own default (sprint-args.mjs). */
export const DEFAULT_GOAL = 'P1/P2';

/**
 * Every role assignable from the wizard's per-member role <select>: the
 * canonical sprint roles only. The backlog role is NOT offered: the
 * supervisor pins it to its own backlog member and injects it into every
 * launch (api.mjs launch(), "Backlog hard pin"), and refuses any other member
 * for it with a 400 -- so offering it could only produce an error. The
 * deprecated 'orchestrator' alias is not offered either.
 */
export const FORM_ROLE_OPTIONS = Object.freeze([...ROLES]);

/** Characters used for the random suffix of an auto-generated branch name. */
const BRANCH_SUFFIX_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

/**
 * Sanitizes a member name into the '[a-z0-9-]+' shape used by the repo's
 * branch-naming convention. Falls back to 'member' if nothing usable remains.
 * @param {string} name
 * @returns {string}
 */
function sanitizeForBranch(name) {
    const cleaned = String(name)
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '');
    return cleaned.length > 0 ? cleaned : 'member';
}

/**
 * Generates 'fleet-sprint/<member>-<xxx>' (apra-fleet-d3r): the branch used
 * when the branch field is blank AND the launch has no name to derive one
 * from. <xxx> is 3 random [a-z0-9] characters, so repeated launches against
 * the same member do not collide.
 * @param {string} member
 * @returns {string}
 */
function generateBranchName(member) {
    let suffix = '';
    for (let i = 0; i < 3; i += 1) {
        suffix += BRANCH_SUFFIX_CHARS[Math.floor(Math.random() * BRANCH_SUFFIX_CHARS.length)];
    }
    return `fleet-sprint/${sanitizeForBranch(member)}-${suffix}`;
}

/**
 * Pure client-side validation + request-body construction for a launch.
 * Never talks to the network -- callers POST `result.body` to POST
 * /api/sprints themselves. Every selected issue root is sent, as one
 * comma-joined `issue` (see the module doc). Optional fields are sent only
 * when set, so a launch that sets none of them sends exactly the body it
 * always did.
 *
 * Validation uses the server's own validators (sprint-args.mjs) and reports
 * the field the server would name, so the wizard can mark it on its step.
 * A blank branch is derived from the name (branchFromName), or from the
 * first member when there is no name.
 *
 * @param {{
 *   selectedRoots: string[],
 *   members: string[],
 *   roleMap?: Record<string, string[]>,
 *   goal: string,
 *   branch: string,
 *   base: string,
 *   name?: string,
 *   budget?: string|number,
 *   maxCycles?: string|number,
 *   skipRegression?: boolean,
 *   overrideRelaunchGate?: boolean,
 * }} input
 * @returns {{ ok: true, body: object }|{ ok: false, error: string, field?: string }}
 */
export function buildLaunchRequestBody(input) {
    const opts = input || {};
    const roots = [];
    for (const raw of (Array.isArray(opts.selectedRoots) ? opts.selectedRoots : [])) {
        const id = typeof raw === 'string' ? raw.trim() : '';
        if (id.length > 0 && roots.indexOf(id) === -1) roots.push(id);
    }
    if (roots.length === 0) {
        return { ok: false, error: 'Select at least one issue from the Backlog to launch.', field: 'issue' };
    }
    const members = Array.isArray(opts.members) ? opts.members.filter((m) => typeof m === 'string' && m.length > 0) : [];
    if (members.length === 0) {
        return { ok: false, error: 'Select at least one member.', field: 'members' };
    }
    if (!GOAL_OPTIONS.includes(opts.goal)) {
        return { ok: false, error: `Goal must be one of: ${GOAL_OPTIONS.join(', ')}.`, field: 'goal' };
    }
    let name;
    try {
        name = validateSprintName(opts.name);
    } catch (err) {
        return { ok: false, error: err.message, field: 'name' };
    }
    let branch = typeof opts.branch === 'string' ? opts.branch.trim() : '';
    if (branch.length === 0) {
        branch = name ? branchFromName(name) : generateBranchName(members[0]);
    }
    const base = typeof opts.base === 'string' ? opts.base.trim() : '';
    if (base.length === 0) {
        return { ok: false, error: 'Base branch name is required.', field: 'base' };
    }
    try {
        validateBranchName(branch, 'branch');
    } catch (err) {
        return { ok: false, error: err.message, field: 'branch' };
    }
    try {
        validateBranchName(base, 'base');
    } catch (err) {
        return { ok: false, error: err.message, field: 'base' };
    }
    try {
        validateBranchPair(branch, base);
    } catch (err) {
        return { ok: false, error: err.message, field: 'branch' };
    }
    const body = { issue: roots.join(','), members, branch, base, goal: opts.goal };
    if (name) body.name = name;
    if (opts.roleMap && typeof opts.roleMap === 'object' && Object.keys(opts.roleMap).length > 0) {
        body.roleMap = opts.roleMap;
    }
    const numberOrBlank = (v) => (v === undefined || v === null || (typeof v === 'string' && v.trim() === '') ? undefined : Number(v));
    const maxCycles = numberOrBlank(opts.maxCycles);
    if (maxCycles !== undefined) {
        try {
            validateMaxCycles(maxCycles);
        } catch (err) {
            return { ok: false, error: err.message, field: 'maxCycles' };
        }
        body.maxCycles = maxCycles;
    }
    const budget = numberOrBlank(opts.budget);
    if (budget !== undefined) {
        try {
            validateBudget(budget);
        } catch (err) {
            return { ok: false, error: err.message, field: 'budget' };
        }
        body.budget = budget;
    }
    if (opts.skipRegression === true) {
        body.phases = { regression: 'skip' };
    }
    // apra-fleet-gey.2: only sent when explicitly checked -- the server-side
    // relaunch gate treats ANY other value as "no override".
    if (opts.overrideRelaunchGate === true) {
        body.overrideRelaunchGate = true;
    }
    return { ok: true, body };
}

/**
 * Renders a POST /api/sprints error response (api.mjs's ApiError JSON shape:
 * `{ error: string, field?: string }`) as a legible operator-facing message.
 * A 409 (member-overlap guard, relaunch gate, unpushed beads) is passed
 * through VERBATIM after a "Conflict:" prefix -- the server's message already
 * names the conflicting sprint(s) and members. A 400 names the offending
 * field alongside the server's exact message.
 * @param {number} status
 * @param {{ error?: string, field?: string }|null|undefined} errJson
 * @returns {string}
 */
export function formatLaunchError(status, errJson) {
    const message = (errJson && typeof errJson.error === 'string' && errJson.error.length > 0)
        ? errJson.error
        : `Launch failed (HTTP ${status}).`;
    if (status === 409) {
        return `Conflict: ${message}`;
    }
    if (status === 400 && errJson && typeof errJson.field === 'string' && errJson.field.length > 0) {
        return `Invalid ${errJson.field}: ${message}`;
    }
    return message;
}

/**
 * The wizard step that owns a launch field the server named in an error, so
 * the result can offer a button straight back to it: 1 Review scope, 2
 * Members and roles, 3 Details, 4 Confirm (nothing to fix on an earlier
 * step, e.g. the unpushed-beads 409, or the relaunch gate whose fix is the
 * override checkbox on Confirm).
 * @param {string|undefined|null} field
 * @param {string} [message] - the server's message (a member-overlap 409 names no field)
 * @returns {1|2|3|4}
 */
export function fieldStep(field, message) {
    const f = typeof field === 'string' ? field.split(',')[0].trim() : '';
    if (f === 'issue' || f === 'target_issue') {
        return typeof message === 'string' && message.indexOf('overrideRelaunchGate') !== -1 ? 4 : 1;
    }
    if (f === 'members' || f === 'roleMap' || f === 'tierOverrides' || f === 'tierPolicy') return 2;
    if (f === 'branch' || f === 'base' || f === 'base_branch' || f === 'goal' || f === 'name'
        || f === 'budget' || f === 'maxCycles' || f === 'phases') return 3;
    if (!f && typeof message === 'string' && /member/i.test(message) && /reserv|overlap|in use|held/i.test(message)) return 2;
    return 4;
}

/**
 * What step 1 shows about the selected roots, from the Backlog rows the page
 * already holds (window.__backlogTasks: `bd list --json` rows plus the
 * `parent` id backlog.mjs stamps on). Pure.
 *
 *   items      one entry per selected id, in selection order: id, title,
 *              type, priority, status, openChildren (direct, not closed),
 *              openDescendants (whole subtree, not closed), container (an
 *              epic, or any bead the rows show children for), and
 *              `missing` when the id is not among the rows (claimed by a
 *              running sprint, or closed, since it was ticked).
 *   overlaps   a root inside another selected root's subtree, with that
 *              ancestor -- harmless (the engine unions the subtrees).
 *   noWork     containers with no open descendants. The rows hold open beads
 *              only, so such a root still counts as work (the engine plans or
 *              verifies it directly), but an epic with nothing open below it
 *              is usually done already -- and a scope with no open bead at all
 *              makes the engine stop with "nothing to do". A childless task,
 *              bug or feature is an ordinary leaf and is not listed.
 *   missing    the ids marked missing.
 *   scopeCount distinct beads the selection covers among the rows.
 * @param {string[]} selectedIds
 * @param {object[]} tasks
 * @returns {{ items: object[], overlaps: Array<{ id: string, insideOf: string }>, noWork: string[], missing: string[], scopeCount: number }}
 */
export function summarizeScope(selectedIds, tasks) {
    const rows = Array.isArray(tasks) ? tasks : [];
    const byId = {};
    const children = {};
    rows.forEach((t) => {
        if (!t || t.id === undefined || t.id === null) return;
        const id = String(t.id);
        byId[id] = t;
        const parent = t.parent === undefined || t.parent === null ? '' : String(t.parent);
        if (parent) {
            if (!children[parent]) children[parent] = [];
            if (children[parent].indexOf(id) === -1) children[parent].push(id);
        }
    });
    const isOpen = (t) => !!t && t.status !== 'closed';
    const subtree = (id) => {
        const out = [];
        const seen = {};
        const stack = (children[id] || []).slice();
        while (stack.length > 0) {
            const c = stack.pop();
            if (seen[c] || c === id) continue;
            seen[c] = true;
            out.push(c);
            (children[c] || []).forEach((g) => stack.push(g));
        }
        return out;
    };
    const ids = [];
    (Array.isArray(selectedIds) ? selectedIds : []).forEach((raw) => {
        const id = typeof raw === 'string' ? raw.trim() : '';
        if (id && ids.indexOf(id) === -1) ids.push(id);
    });
    const covered = {};
    const items = ids.map((id) => {
        const t = byId[id];
        const desc = subtree(id);
        const openDesc = desc.filter((c) => isOpen(byId[c]));
        covered[id] = true;
        openDesc.forEach((c) => { covered[c] = true; });
        const type = t && typeof t.issue_type === 'string' ? t.issue_type : '';
        return {
            id,
            title: t && typeof t.title === 'string' ? t.title : '',
            type,
            priority: t && typeof t.priority === 'number' ? t.priority : null,
            status: t && typeof t.status === 'string' ? t.status : '',
            openChildren: (children[id] || []).filter((c) => isOpen(byId[c])).length,
            openDescendants: openDesc.length,
            container: type === 'epic' || desc.length > 0,
            missing: !t,
        };
    });
    const overlaps = [];
    ids.forEach((id) => {
        // Walk up the parent chain; the nearest selected ancestor wins.
        let cur = byId[id];
        const seen = {};
        while (cur && cur.parent !== undefined && cur.parent !== null && String(cur.parent) && !seen[String(cur.parent)]) {
            const p = String(cur.parent);
            seen[p] = true;
            if (p !== id && ids.indexOf(p) !== -1) {
                overlaps.push({ id, insideOf: p });
                break;
            }
            cur = byId[p];
        }
    });
    const noWork = items.filter((it) => !it.missing && it.container && it.openDescendants === 0).map((it) => it.id);
    const missing = items.filter((it) => it.missing).map((it) => it.id);
    return { items, overlaps, noWork, missing, scopeCount: Object.keys(covered).length };
}

/**
 * Takes one bead out of a launch's scope, for real. While any of its
 * ancestors is still a selected root the engine would work it as part of
 * that ancestor's subtree, so each selected ancestor stops being a root and
 * its other children (the bead's siblings, and the siblings of the ancestors
 * in between) become roots in its place. Pure.
 * @param {string[]} roots - the selected roots, in selection order
 * @param {string} id - the bead to exclude
 * @param {object[]} tasks - current Backlog rows (`id`, `parent`)
 * @param {Record<string, string|null|undefined>} [parents] - extra id -> parent
 *   links (rows seen earlier), consulted when a row is not in `tasks`
 * @returns {{ roots: string[], split: string[] }} the new roots, and the
 *   ancestors that stopped being roots
 */
export function excludeFromRoots(roots, id, tasks, parents) {
    const out = (Array.isArray(roots) ? roots : []).filter((r) => r !== id);
    const rows = Array.isArray(tasks) ? tasks : [];
    const parentOf = (x) => {
        for (let i = 0; i < rows.length; i += 1) {
            if (rows[i] && String(rows[i].id) === x) {
                return rows[i].parent === undefined || rows[i].parent === null ? '' : String(rows[i].parent);
            }
        }
        const p = parents && typeof parents === 'object' ? parents[x] : undefined;
        return p === undefined || p === null ? '' : String(p);
    };
    const path = [id];
    let p = parentOf(id);
    while (p && path.indexOf(p) === -1) {
        path.push(p);
        p = parentOf(p);
    }
    let top = -1;
    for (let i = 1; i < path.length; i += 1) if (out.indexOf(path[i]) !== -1) top = i;
    const split = [];
    for (let j = top; j >= 1; j -= 1) {
        const anc = path[j];
        const at = out.indexOf(anc);
        if (at !== -1) {
            split.push(anc);
            out.splice(at, 1);
        }
        rows.forEach((t) => {
            if (!t || t.parent === undefined || t.parent === null || String(t.parent) !== anc) return;
            const cid = String(t.id);
            if (cid !== path[j - 1] && out.indexOf(cid) === -1) out.push(cid);
        });
    }
    return { roots: out, split };
}

/**
 * Classifies one GET /api/sprints/:id answer while the wizard watches a
 * freshly launched sprint through its launch window:
 *   'live'    the child is running;
 *   'failed'  it ended during launch (a launch-failed or crashed history
 *             event, or a child exit with a non-zero code or a signal);
 *   'ended'   it already reached a terminal state normally;
 *   'unknown' anything else (404, empty, an unreachable child).
 * @param {number} status
 * @param {object|null|undefined} json
 * @returns {{ state: 'live'|'failed'|'ended'|'unknown', reason?: string }}
 */
export function classifyLaunchProgress(status, json) {
    if (status !== 200 || !json || typeof json !== 'object') return { state: 'unknown' };
    const latest = json.latest && typeof json.latest === 'object' ? json.latest : null;
    if (latest) {
        const ev = latest.event;
        if (ev === 'launch-failed' || ev === 'crashed') {
            return { state: 'failed', reason: latest.reason || ev };
        }
        if (ev === 'child-exited') {
            if ((typeof latest.exitCode === 'number' && latest.exitCode !== 0) || latest.signal) {
                return { state: 'failed', reason: latest.signal ? 'child exited on signal ' + latest.signal : 'child exited with code ' + latest.exitCode };
            }
            return { state: 'ended' };
        }
        if (ev === 'finished') return { state: 'ended' };
    }
    if (json.terminal === true) return { state: 'ended' };
    if (json.live === true) return { state: 'live' };
    return { state: 'unknown' };
}

/* c8 ignore start -- browser-only; exercised through the rendered page */
/**
 * The wizard's browser behaviour. Embedded into the page via `.toString()`
 * and called with a small JSON config; every helper it calls by bare name
 * (buildLaunchRequestBody, summarizeScope, defaultSprintName, ...) is
 * embedded alongside it in the same script scope. DOM APIs and textContent
 * only -- bead titles and member names are never assigned via innerHTML.
 * @param {{ roleOptions: string[], goalOptions: string[], defaultGoal: string, nameMax: number }} cfg
 */
function launchWizardClient(cfg) {
    var selectedRoots = [];
    var backlogEl = document.getElementById('backlog');
    var tray = document.getElementById('launch-tray');
    var countEl = document.getElementById('launch-selected-count');
    var selectedIssuesEl = document.getElementById('launch-selected-issues');
    var openBtn = document.getElementById('launch-open-wizard');
    var clearBtn = document.getElementById('launch-clear-selection');
    var selectAllBtn = document.getElementById('launch-select-all');
    var dialog = document.getElementById('launch-wizard');
    var form = document.getElementById('launch-sprint-form');
    if (!tray || !dialog || !form) return;

    var step = 1;
    var maxStep = 1;
    var members = [];
    var memberState = {};
    var membersLoaded = false;
    var nameTouched = false;
    var branchTouched = false;
    var suffixRandoms = [Math.random(), Math.random(), Math.random()];
    var launching = false;
    var launched = false;
    var splitNotice = '';
    var watchTimer = null;
    var knownTasks = {};

    function el(tag, attrs, kids) {
        var n = document.createElement(tag);
        if (attrs) {
            Object.keys(attrs).forEach(function (k) {
                var v = attrs[k];
                if (v === null || v === undefined || v === false) return;
                if (k === 'text') n.textContent = v;
                else if (k === 'className') n.className = v;
                else if (k === 'onclick') n.addEventListener('click', v);
                else n.setAttribute(k, v === true ? '' : String(v));
            });
        }
        (kids || []).forEach(function (c) {
            if (c === null || c === undefined || c === false) return;
            n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
        });
        return n;
    }
    function byId(id) { return document.getElementById(id); }
    function clear(node) { while (node && node.firstChild) node.removeChild(node.firstChild); }

    // ---- Backlog selection ------------------------------------------------
    // window.__fleetSeLaunch.isSelected() is a tiny cross-script hook:
    // backlog.mjs's own client script re-renders #backlog-table (collapse/
    // expand, filters) and reads it to re-check rows a fresh innerHTML drops.
    window.__fleetSeLaunch = {
        isSelected: function (id) { return selectedRoots.indexOf(id) !== -1; },
    };

    function rememberTasks() {
        var list = window.__backlogTasks || [];
        for (var i = 0; i < list.length; i += 1) {
            if (list[i] && list[i].id !== undefined) knownTasks[String(list[i].id)] = list[i];
        }
    }

    function setSelected(id, checked) {
        var idx = selectedRoots.indexOf(id);
        if (checked && idx === -1) selectedRoots.push(id);
        else if (!checked && idx !== -1) selectedRoots.splice(idx, 1);
    }

    // Taking a bead out of the scope: see excludeFromRoots().
    function excludeFromScope(id) {
        rememberTasks();
        var parents = {};
        Object.keys(knownTasks).forEach(function (k) { parents[k] = knownTasks[k].parent; });
        var r = excludeFromRoots(selectedRoots, id, window.__backlogTasks || [], parents);
        selectedRoots = r.roots;
        if (r.split.length > 0) {
            splitNotice = r.split.join(', ') + (r.split.length === 1 ? ' is' : ' are') + ' no longer a root, so ' + id +
                ' is really out of scope; ' + (r.split.length === 1 ? 'its' : 'their') + ' other open children were selected individually.';
        }
        // Scope changed: an override given for an earlier refusal no longer applies.
        byId('launch-override-gate').checked = false;
        return r.split;
    }

    function syncRowChecks() {
        if (!backlogEl) return;
        backlogEl.querySelectorAll('input.bead-select-checkbox').forEach(function (cb) {
            var on = selectedRoots.indexOf(cb.getAttribute('data-bead-id')) !== -1;
            cb.checked = on;
            var tr = cb.closest('tr');
            if (tr) tr.classList.toggle('bead-row-selected', on);
        });
    }

    function renderTray() {
        var n = selectedRoots.length;
        countEl.textContent = String(n);
        clear(selectedIssuesEl);
        if (n === 0) {
            selectedIssuesEl.textContent = 'No beads selected. Tick Backlog rows to choose the sprint\'s scope; ticking a parent selects its visible children.';
        } else {
            selectedIssuesEl.appendChild(el('span', { className: 'lw-tray-label', text: n === 1 ? '1 bead selected:' : n + ' beads selected:' }));
            var shown = selectedRoots.slice(0, 6);
            shown.forEach(function (id) {
                selectedIssuesEl.appendChild(el('span', { className: 'lw-chip', title: (knownTasks[id] && knownTasks[id].title) || id }, [id]));
            });
            if (n > shown.length) selectedIssuesEl.appendChild(el('span', { className: 'lw-chip lw-chip-more', text: '+' + (n - shown.length) + ' more' }));
        }
        if (splitNotice) selectedIssuesEl.appendChild(el('span', { className: 'lw-tray-note', role: 'status', text: splitNotice }));
        openBtn.disabled = n === 0;
        openBtn.textContent = n === 0 ? 'Launch sprint' : 'Launch sprint (' + n + ')';
        openBtn.setAttribute('aria-label', n === 0 ? 'Launch sprint: select at least one bead first' : 'Launch sprint with ' + n + ' selected bead' + (n === 1 ? '' : 's'));
        clearBtn.disabled = n === 0;
        tray.classList.toggle('lw-tray-active', n > 0);
    }

    // A row's nesting depth is encoded in its first <td>'s inline
    // padding-left (renderBeadsHtml: '8 + indent' px, indent = depth * 20).
    function rowDepth(tr) {
        var td = tr.querySelector('td');
        var n = td ? parseInt(td.style.paddingLeft, 10) : NaN;
        return isNaN(n) ? 0 : n;
    }
    // Ticking (or unticking) a row also ticks every VISIBLE descendant row
    // directly below it in document order. Collapsed descendants are
    // unaffected, as they are invisible to every other interaction here.
    function cascadeToDescendants(tr, checked) {
        var depth = rowDepth(tr);
        var next = tr.nextElementSibling;
        while (next && next.matches && next.matches('tr[data-bead-id]') && rowDepth(next) > depth) {
            var childCb = next.querySelector('.bead-select-checkbox');
            if (childCb && childCb.checked !== checked) {
                childCb.checked = checked;
                setSelected(childCb.getAttribute('data-bead-id'), checked);
                next.classList.toggle('bead-row-selected', checked);
            }
            next = next.nextElementSibling;
        }
    }

    if (backlogEl) {
        backlogEl.addEventListener('change', function (ev) {
            var cb = ev.target;
            if (!cb || !cb.classList || !cb.classList.contains('bead-select-checkbox')) return;
            var id = cb.getAttribute('data-bead-id');
            var row = cb.closest('tr[data-bead-id]');
            splitNotice = '';
            if (cb.checked) setSelected(id, true);
            if (row) row.classList.toggle('bead-row-selected', cb.checked);
            if (row) cascadeToDescendants(row, cb.checked);
            if (!cb.checked) {
                excludeFromScope(id);
                syncRowChecks();
            }
            rememberTasks();
            renderTray();
        });
    }
    selectAllBtn.addEventListener('click', function () {
        if (!backlogEl) return;
        backlogEl.querySelectorAll('input.bead-select-checkbox').forEach(function (cb) {
            setSelected(cb.getAttribute('data-bead-id'), true);
        });
        rememberTasks();
        syncRowChecks();
        renderTray();
    });
    clearBtn.addEventListener('click', function () {
        selectedRoots = [];
        splitNotice = '';
        syncRowChecks();
        renderTray();
    });
    openBtn.addEventListener('click', function () { openWizard(); });

    // ---- Wizard frame -----------------------------------------------------
    var panels = form.querySelectorAll('[data-panel]');
    var stepBtns = form.querySelectorAll('[data-step]');
    var backBtn = byId('launch-back');
    var nextBtn = byId('launch-next');
    var submitBtn = byId('launch-submit');
    var stepErr = byId('launch-step-error');

    function openWizard() {
        if (selectedRoots.length === 0) return;
        rememberTasks();
        resetResult();
        launched = false;
        submitBtn.hidden = true;
        byId('launch-cancel').textContent = 'Cancel';
        // A relaunch-gate override answers one refused launch; it never
        // carries over to another wizard session.
        byId('launch-override-wrap').hidden = true;
        byId('launch-override-gate').checked = false;
        maxStep = 1;
        renderScope();
        refreshDefaults();
        showStep(1);
        if (typeof dialog.showModal === 'function') {
            if (!dialog.open) dialog.showModal();
        } else {
            dialog.setAttribute('open', '');
        }
        loadMembers();
        var h = byId('launch-step-title-1');
        if (h) h.focus();
    }
    function closeWizard() {
        if (typeof dialog.close === 'function' && dialog.open) dialog.close();
        else dialog.removeAttribute('open');
        if (openBtn && !openBtn.disabled) {
            openBtn.focus();
        } else {
            // After a launch the call to action is disabled (nothing is
            // selected): keep focus on the page instead of losing it.
            var fallback = document.querySelector('#tab-bar .tab-btn.active') || document.querySelector('#tab-bar .tab-btn');
            if (fallback) fallback.focus();
        }
    }
    form.querySelectorAll('[data-close]').forEach(function (b) { b.addEventListener('click', closeWizard); });
    // Escape: the native <dialog> fires 'cancel'; the keydown handler gives
    // a fallback (non-modal) dialog the same behaviour.
    dialog.addEventListener('cancel', function (ev) { ev.preventDefault(); closeWizard(); });
    dialog.addEventListener('keydown', function (ev) {
        if (ev.key === 'Escape') { ev.preventDefault(); closeWizard(); }
    });
    // A click on the backdrop (outside the dialog box) closes it too.
    dialog.addEventListener('click', function (ev) {
        if (ev.target === dialog) closeWizard();
    });

    function showStep(n) {
        step = n;
        if (n > maxStep) maxStep = n;
        panels.forEach(function (p) {
            p.hidden = Number(p.getAttribute('data-panel')) !== n;
        });
        stepBtns.forEach(function (b) {
            var s = Number(b.getAttribute('data-step'));
            var li = b.closest('li');
            if (s === n) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current');
            b.disabled = launched ? s !== n : s > maxStep;
            if (li) {
                li.classList.toggle('lw-step-done', s < n);
                li.classList.toggle('lw-step-current', s === n);
            }
        });
        backBtn.hidden = n === 1 || launched;
        nextBtn.hidden = n === 4 || launched;
        submitBtn.hidden = n !== 4 || launched;
        stepErr.textContent = '';
        if (n === 4) renderSummary();
    }
    function goTo(n) {
        if (launched) return;
        showStep(n);
        var h = byId('launch-step-title-' + n);
        if (h) h.focus();
    }
    stepBtns.forEach(function (b) {
        b.addEventListener('click', function () {
            var s = Number(b.getAttribute('data-step'));
            if (s <= maxStep && !launched) goTo(s);
        });
    });
    backBtn.addEventListener('click', function () { if (step > 1 && !launched) goTo(step - 1); });
    nextBtn.addEventListener('click', function () {
        var problem = checkStep(step);
        if (problem) {
            stepErr.textContent = problem;
            return;
        }
        goTo(step + 1);
    });
    // Enter inside a text field moves on (Next) instead of submitting early.
    form.addEventListener('keydown', function (ev) {
        if (ev.key !== 'Enter' || step === 4) return;
        var t = ev.target;
        if (t && t.tagName === 'INPUT' && t.type !== 'checkbox' && t.type !== 'radio') {
            ev.preventDefault();
            nextBtn.click();
        }
    });

    function checkStep(n) {
        if (n === 1 && selectedRoots.length === 0) return 'Select at least one bead to launch.';
        if (n === 2 && chosenMembers().length === 0) return 'Select at least one member.';
        if (n === 3) {
            var r = buildLaunchRequestBody(collect());
            clearFieldErrors();
            if (!r.ok && fieldStep(r.field) === 3) {
                markField(r.field, r.error);
                return 'Fix the highlighted field to continue.';
            }
        }
        return '';
    }

    // ---- Step 1: scope ----------------------------------------------------
    function renderScope() {
        var list = byId('launch-scope-list');
        var warn = byId('launch-scope-warnings');
        // The CURRENT Backlog rows, so a bead claimed or closed since it was
        // ticked shows as missing; remembered rows only supply its title.
        var s = summarizeScope(selectedRoots, window.__backlogTasks || []);
        s.items.forEach(function (it) {
            if (it.missing && !it.title && knownTasks[it.id] && typeof knownTasks[it.id].title === 'string') it.title = knownTasks[it.id].title;
        });
        clear(list);
        clear(warn);
        byId('launch-scope-count').textContent = s.items.length === 1
            ? '1 root bead, ' + s.scopeCount + ' bead' + (s.scopeCount === 1 ? '' : 's') + ' in scope'
            : s.items.length + ' root beads, ' + s.scopeCount + ' beads in scope';
        s.items.forEach(function (it) {
            var childText = it.missing ? 'not in the backlog any more'
                : (it.openChildren === 0 ? 'no open children'
                    : it.openChildren + ' open child' + (it.openChildren === 1 ? '' : 'ren') + (it.openDescendants > it.openChildren ? ', ' + it.openDescendants + ' below in all' : ''));
            var meta = el('div', { className: 'lw-bead-meta' }, [
                el('span', { className: 'lw-badge lw-badge-type', text: it.type || 'bead' }),
                it.priority !== null ? el('span', { className: 'lw-badge lw-badge-pri lw-pri-' + it.priority, text: 'P' + it.priority }) : null,
                el('span', { className: 'lw-muted', text: childText }),
            ]);
            var removeBtn = el('button', {
                type: 'button', className: 'lw-icon-btn', 'aria-label': 'Remove ' + it.id + ' from this sprint',
                onclick: function () {
                    splitNotice = '';
                    excludeFromScope(it.id);
                    syncRowChecks();
                    renderTray();
                    renderScope();
                    refreshDefaults();
                    if (selectedRoots.length === 0) {
                        byId('launch-scope-list').appendChild(el('li', { className: 'lw-muted', text: 'Nothing selected any more. Close the wizard and tick Backlog rows.' }));
                    }
                },
            }, ['Remove']);
            list.appendChild(el('li', { className: 'lw-bead' + (it.missing ? ' lw-bead-missing' : '') }, [
                el('div', { className: 'lw-bead-main' }, [
                    el('div', { className: 'lw-bead-head' }, [
                        el('code', { className: 'lw-bead-id', text: it.id }),
                        el('span', { className: 'lw-bead-title', text: it.title || '(untitled)' }),
                    ]),
                    meta,
                ]),
                removeBtn,
            ]));
        });
        if (splitNotice) {
            warn.appendChild(el('div', { className: 'lw-alert lw-alert-info', role: 'note' }, [splitNotice]));
        }
        if (s.missing.length > 0) {
            warn.appendChild(el('div', { className: 'lw-alert lw-alert-warn', role: 'note' }, [
                el('strong', { text: 'Not in the backlog: ' }),
                s.missing.join(', ') + '. A running sprint may already hold it, or it was closed after you ticked it; the launch may be refused. Remove it, or refresh the Backlog.',
            ]));
        }
        if (s.noWork.length > 0) {
            warn.appendChild(el('div', { className: 'lw-alert lw-alert-warn', role: 'note' }, [
                el('strong', { text: 'Nothing below to work on: ' }),
                s.noWork.join(', ') + (s.noWork.length === 1 ? ' has' : ' have') + ' no open child beads. The sprint can only plan or verify ' + (s.noWork.length === 1 ? 'it' : 'them') + ' directly, and stops with "nothing to do" if that work is already done.',
            ]));
        }
        if (s.overlaps.length > 0) {
            var redundant = s.overlaps.map(function (o) { return o.id; });
            warn.appendChild(el('div', { className: 'lw-alert lw-alert-info', role: 'note' }, [
                el('strong', { text: 'Overlapping roots (harmless): ' }),
                s.overlaps.map(function (o) { return o.id + ' is inside ' + o.insideOf; }).join('; ') + '. The scope is the union of every root\'s subtree, so nothing is worked twice. ',
                el('button', {
                    type: 'button', className: 'lw-link-btn',
                    onclick: function () {
                        redundant.forEach(function (id) { setSelected(id, false); });
                        syncRowChecks();
                        renderTray();
                        renderScope();
                        refreshDefaults();
                    },
                }, ['Keep only the top-level roots']),
            ]));
        }
    }

    // ---- Step 2: members and roles -----------------------------------------
    function isBacklogMember(m) {
        return !!m.unreservable && (m.llmProvider === 'none' || (Array.isArray(m.tags) && m.tags.indexOf('backlog') !== -1));
    }
    function loadMembers() {
        var box = byId('launch-members');
        if (!membersLoaded) box.textContent = 'Loading members...';
        fetch('/api/members').then(function (r) {
            return r.json().catch(function () { return {}; }).then(function (json) {
                if (!r.ok) throw new Error((json && typeof json.error === 'string' && json.error) || 'HTTP ' + r.status);
                return json;
            });
        }).then(function (data) {
            var raw = (data && Array.isArray(data.members)) ? data.members : [];
            members = raw.map(function (m) { return typeof m === 'string' ? { name: m } : m; })
                .filter(function (m) { return m && typeof m.name === 'string' && m.name; });
            membersLoaded = true;
            renderMembers();
        }).catch(function (err) {
            // Never launch with a member list the operator cannot see.
            members = [];
            membersLoaded = false;
            box.textContent = 'Failed to load members: ' + err.message;
            updateMemberCount();
        });
    }
    function chosenMembers() {
        return members.filter(function (m) { return memberState[m.name] && memberState[m.name].on && !isBacklogMember(m); })
            .map(function (m) { return m.name; });
    }
    function renderMembers() {
        var box = byId('launch-members');
        clear(box);
        if (members.length === 0) {
            box.appendChild(el('p', { className: 'lw-muted', text: 'No members registered with the fleet.' }));
            updateMemberCount();
            return;
        }
        var list = el('ul', { className: 'lw-members' });
        members.forEach(function (m, i) {
            var name = m.name;
            if (!memberState[name]) memberState[name] = { on: false, role: '' };
            var st = memberState[name];
            var backlog = isBacklogMember(m);
            var id = 'launch-member-' + i;
            var status;
            if (backlog) status = el('span', { className: 'lw-pill lw-pill-muted', text: 'backlog member - assigned automatically' });
            else if (m.reserved && !m.unreservable) status = el('span', { className: 'lw-pill lw-pill-warn', text: 'reserved by ' + (m.reservedBy || 'another sprint') });
            else if (m.unreservable) status = el('span', { className: 'lw-pill lw-pill-ok', text: 'shared - available' });
            else status = el('span', { className: 'lw-pill lw-pill-ok', text: 'available' });
            var cb = el('input', { type: 'checkbox', id: id, className: 'launch-member-checkbox', value: name, disabled: backlog });
            cb.checked = !backlog && st.on;
            var roleSel = el('select', { className: 'launch-member-role', 'data-member': name, 'aria-label': 'Role for ' + name, disabled: backlog || !st.on });
            roleSel.appendChild(el('option', { value: '', text: 'Any role' }));
            cfg.roleOptions.forEach(function (r) {
                var o = el('option', { value: r, text: r });
                if (st.role === r) o.selected = true;
                roleSel.appendChild(o);
            });
            var metaBits = [m.type, m.os, m.llmProvider].filter(function (x) { return typeof x === 'string' && x && x !== 'unknown'; });
            var li = el('li', { className: 'lw-member' + (cb.checked ? ' lw-member-on' : '') + (backlog ? ' lw-member-disabled' : '') }, [
                cb,
                el('label', { for: id, className: 'lw-member-label' }, [
                    el('span', { className: 'lw-member-name', text: name }),
                    metaBits.length ? el('span', { className: 'lw-muted lw-member-meta', text: metaBits.join(' - ') }) : null,
                ]),
                status,
                roleSel,
            ]);
            cb.addEventListener('change', function () {
                st.on = cb.checked;
                roleSel.disabled = !cb.checked;
                li.classList.toggle('lw-member-on', cb.checked);
                updateMemberCount();
            });
            roleSel.addEventListener('change', function () { st.role = roleSel.value; });
            list.appendChild(li);
        });
        box.appendChild(list);
        updateMemberCount();
    }
    function updateMemberCount() {
        var n = chosenMembers().length;
        byId('launch-members-count').textContent = n === 0 ? 'No members selected' : n + ' member' + (n === 1 ? '' : 's') + ' selected';
        var reserved = members.filter(function (m) { return memberState[m.name] && memberState[m.name].on && m.reserved && !m.unreservable; });
        var note = byId('launch-members-note');
        note.textContent = reserved.length > 0
            ? 'Reserved: ' + reserved.map(function (m) { return m.name + ' (by ' + m.reservedBy + ')'; }).join(', ') + '. The launch is refused while another sprint holds a member, unless the supervisor can prove that holder has ended.'
            : '';
        note.hidden = reserved.length === 0;
    }
    function roleMapOf() {
        var map = {};
        chosenMembers().forEach(function (name) {
            var role = memberState[name].role;
            if (role) {
                if (!map[role]) map[role] = [];
                map[role].push(name);
            }
        });
        return map;
    }

    // ---- Step 3: details ----------------------------------------------------
    var nameInput = byId('launch-name');
    var branchInput = byId('launch-branch');
    var baseInput = byId('launch-base');
    // The supervisor's generateSprintName command (POST /api/commands/...)
    // names the selection. The title-based default fills the field at once;
    // the command's answer replaces it when it arrives, only while the
    // operator has not edited the name and the selection is unchanged. Any
    // error keeps the title-based default.
    var generated = null;
    var generatedFor = '';
    function selectionKey() { return selectedRoots.join(','); }
    function requestGeneratedName() {
        var key = selectionKey();
        if (!key || key === generatedFor || typeof fetch !== 'function') return;
        generatedFor = key;
        var beads = selectedRoots.slice(0, 100).map(function (id) {
            var t = knownTasks[id] || {};
            var b = { id: id };
            if (typeof t.title === 'string' && t.title) b.title = t.title.slice(0, 200);
            if (typeof t.issue_type === 'string' && t.issue_type) b.type = t.issue_type.slice(0, 40);
            if (typeof t.priority === 'number' && Math.floor(t.priority) === t.priority) b.priority = t.priority;
            return b;
        });
        fetch('/api/commands/generateSprintName', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ v: 1, args: { beads: beads } }),
        }).then(function (res) {
            return res.ok ? res.json() : null;
        }).then(function (res) {
            if (!res || selectionKey() !== key) return;
            var name;
            try { name = validateSprintName(res.name); } catch (e) { name = undefined; }
            if (!name) return;
            var wasSuggested = !nameTouched;
            generated = { key: key, name: name, description: typeof res.description === 'string' ? res.description : '' };
            var desc = byId('launch-name-desc');
            if (desc) { desc.textContent = generated.description; desc.hidden = !generated.description; }
            if (wasSuggested) refreshDefaults();
        }).catch(function () { /* keep the title-based default */ });
    }
    function suggestedName() {
        if (generated && generated.key === selectionKey()) return generated.name;
        return defaultSprintName(selectedRoots.map(function (id) {
            return { id: id, title: knownTasks[id] && knownTasks[id].title };
        }));
    }
    function derivedBranch(name) {
        var i = 0;
        return branchFromName(name || suggestedName() || 'sprint', function () { return suffixRandoms[(i++) % 3]; });
    }
    function updateNameCount() {
        byId('launch-name-count').textContent = nameInput.value.trim().length + ' / ' + cfg.nameMax;
    }
    function refreshDefaults() {
        requestGeneratedName();
        var desc = byId('launch-name-desc');
        if (desc && !(generated && generated.key === selectionKey())) { desc.textContent = ''; desc.hidden = true; }
        if (!nameTouched) nameInput.value = suggestedName();
        if (!branchTouched) branchInput.value = derivedBranch(nameInput.value.trim());
        byId('launch-branch-hint').textContent = branchTouched
            ? 'Your own. Letters, digits, ".", "_", "-" and "/" only.'
            : 'Derived from the name; edit to choose your own.';
        updateNameCount();
    }
    nameInput.addEventListener('input', function () {
        nameTouched = nameInput.value.trim() !== suggestedName();
        if (!branchTouched) branchInput.value = derivedBranch(nameInput.value.trim());
        updateNameCount();
        liveCheck('name');
    });
    branchInput.addEventListener('input', function () {
        branchTouched = branchInput.value.trim() !== '' && branchInput.value.trim() !== derivedBranch(nameInput.value.trim());
        if (!branchTouched && branchInput.value.trim() === '') branchInput.value = derivedBranch(nameInput.value.trim());
        byId('launch-branch-hint').textContent = branchTouched
            ? 'Your own. Letters, digits, ".", "_", "-" and "/" only.'
            : 'Derived from the name; edit to choose your own.';
        liveCheck('branch');
    });
    baseInput.addEventListener('input', function () { liveCheck('base'); liveCheck('branch'); });
    byId('launch-name-reset').addEventListener('click', function () {
        nameTouched = false;
        branchTouched = false;
        refreshDefaults();
        clearFieldErrors();
        nameInput.focus();
    });

    var FIELD_INPUT = { name: 'launch-name', branch: 'launch-branch', base: 'launch-base', goal: 'launch-goal-p1', budget: 'launch-budget', maxCycles: 'launch-max-cycles' };
    function clearFieldErrors() {
        Object.keys(FIELD_INPUT).forEach(function (f) {
            var input = byId(FIELD_INPUT[f]);
            var msg = byId('launch-err-' + f);
            if (input) input.removeAttribute('aria-invalid');
            if (msg) { msg.textContent = ''; msg.hidden = true; }
        });
    }
    function markField(field, message) {
        var input = byId(FIELD_INPUT[field]);
        var msg = byId('launch-err-' + field);
        if (input) input.setAttribute('aria-invalid', 'true');
        if (msg) { msg.textContent = message; msg.hidden = false; }
        if (field === 'budget' || field === 'maxCycles') byId('launch-advanced').open = true;
        if (input && step === 3) input.focus();
    }
    function liveCheck(field) {
        var r = buildLaunchRequestBody(collect());
        var input = byId(FIELD_INPUT[field]);
        var msg = byId('launch-err-' + field);
        if (!input || !msg) return;
        if (!r.ok && r.field === field) {
            input.setAttribute('aria-invalid', 'true');
            msg.textContent = r.error;
            msg.hidden = false;
        } else {
            input.removeAttribute('aria-invalid');
            msg.textContent = '';
            msg.hidden = true;
        }
    }
    function goalValue() {
        var on = form.querySelector('input[name="launch-goal"]:checked');
        return on ? on.value : cfg.defaultGoal;
    }
    function collect() {
        return {
            selectedRoots: selectedRoots,
            // Members are only known once step 2 has loaded; validating step 3
            // never fails on them before that.
            members: chosenMembers().length > 0 ? chosenMembers() : ['(pending)'],
            roleMap: roleMapOf(),
            goal: goalValue(),
            name: nameInput.value,
            branch: branchInput.value,
            base: baseInput.value,
            budget: byId('launch-budget').value,
            maxCycles: byId('launch-max-cycles').value,
            skipRegression: byId('launch-skip-regression').checked,
            overrideRelaunchGate: byId('launch-override-gate').checked,
        };
    }
    function collectForLaunch() {
        var o = collect();
        o.members = chosenMembers();
        return o;
    }

    // ---- Step 4: confirm and launch ------------------------------------------
    function renderSummary() {
        var dl = byId('launch-summary');
        clear(dl);
        var r = buildLaunchRequestBody(collectForLaunch());
        var b = r.ok ? r.body : null;
        function row(label, value, toStep) {
            dl.appendChild(el('div', { className: 'lw-sum-row' }, [
                el('dt', { text: label }),
                el('dd', {}, [
                    el('span', { text: value }),
                    toStep ? el('button', { type: 'button', className: 'lw-link-btn', 'aria-label': 'Edit ' + label, onclick: function () { goTo(toStep); } }, ['Edit']) : null,
                ]),
            ]));
        }
        var rm = roleMapOf();
        var roleText = chosenMembers().map(function (n) {
            var role = Object.keys(rm).filter(function (k) { return rm[k].indexOf(n) !== -1; })[0];
            return role ? n + ' (' + role + ')' : n;
        }).join(', ');
        row('Name', b && b.name ? b.name : '(none: the supervisor names it from the beads)', 3);
        row('Scope', selectedRoots.length + ' root' + (selectedRoots.length === 1 ? '' : 's') + ': ' + selectedRoots.join(', '), 1);
        row('Members', roleText || '(none)', 2);
        row('Branch', (b ? b.branch : branchInput.value) + '  ->  ' + (b ? b.base : baseInput.value), 3);
        row('Goal', goalValue(), 3);
        var extras = [];
        if (b && b.budget !== undefined) extras.push('budget ' + b.budget + ' USD');
        if (b && b.maxCycles !== undefined) extras.push('at most ' + b.maxCycles + ' cycles');
        if (b && b.phases) extras.push('regression skipped');
        if (b && b.overrideRelaunchGate) extras.push('relaunch gate overridden');
        row('Options', extras.length ? extras.join(', ') : 'engine defaults', 3);
        if (!r.ok) stepErr.textContent = r.error;
    }

    // Ticking the relaunch-gate override shows in the summary at once.
    byId('launch-override-gate').addEventListener('change', function () { if (step === 4 && !launched) renderSummary(); });

    var resultEl = byId('launch-result');
    function resetResult() {
        if (watchTimer) { clearTimeout(watchTimer); watchTimer = null; }
        clear(resultEl);
        resultEl.className = 'lw-result';
        submitBtn.disabled = false;
        launching = false;
    }
    function showError(text, fixStep) {
        clear(resultEl);
        resultEl.className = 'lw-result lw-result-error';
        resultEl.appendChild(el('p', { className: 'lw-result-text', text: text }));
        if (fixStep && fixStep < 4) {
            var labels = { 1: 'Back to scope', 2: 'Back to members', 3: 'Back to details' };
            resultEl.appendChild(el('button', { type: 'button', className: 'btn btn-secondary', onclick: function () { goTo(fixStep); } }, [labels[fixStep]]));
        }
    }

    form.addEventListener('submit', function (ev) {
        ev.preventDefault();
        if (step !== 4 || launching || launched) return;
        var result = buildLaunchRequestBody(collectForLaunch());
        if (!result.ok) {
            showError(result.error, fieldStep(result.field));
            return;
        }
        launching = true;
        submitBtn.disabled = true;
        clear(resultEl);
        resultEl.className = 'lw-result';
        resultEl.appendChild(el('p', { className: 'lw-result-text', text: 'Launching...' }));
        fetch('/api/sprints', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(result.body),
        }).then(function (res) {
            return res.json().catch(function () { return {}; }).then(function (json) {
                return { status: res.status, json: json };
            });
        }).then(function (r) {
            launching = false;
            if (r.status === 201) {
                showLaunched(r.json || {});
                return;
            }
            submitBtn.disabled = false;
            var j = r.json || {};
            if (r.status === 409 && typeof j.error === 'string' && j.error.indexOf('overrideRelaunchGate') !== -1) {
                byId('launch-override-wrap').hidden = false;
            }
            showError(formatLaunchError(r.status, j), fieldStep(j.field, j.error));
        }).catch(function (err) {
            launching = false;
            submitBtn.disabled = false;
            showError('Launch request failed: ' + err.message, 4);
        });
    });

    function showLaunched(j) {
        var id = j.sprintId || '';
        clear(resultEl);
        resultEl.className = 'lw-result lw-result-ok';
        resultEl.appendChild(el('p', { className: 'lw-result-text' }, [
            'Launched ',
            el('strong', { text: j.name || id }),
            j.name ? el('span', { className: 'lw-muted', text: ' (' + id + ')' }) : null,
            '.',
        ]));
        var warnings = Array.isArray(j.warnings) ? j.warnings.slice() : [];
        if (j.buildVersionWarning) warnings.push(j.buildVersionWarning);
        if (warnings.length > 0) {
            var ul = el('ul', { className: 'lw-warnings' });
            warnings.forEach(function (w) { ul.appendChild(el('li', { text: 'Warning: ' + w })); });
            resultEl.appendChild(ul);
        }
        resultEl.appendChild(el('div', { className: 'lw-result-actions' }, [
            el('a', { className: 'btn lw-primary', href: '/sprints/' + encodeURIComponent(id) + '/live', target: '_blank', rel: 'noopener' }, ['Open live view']),
            el('button', {
                type: 'button', className: 'btn btn-secondary',
                onclick: function () {
                    closeWizard();
                    // The dashboard's tab buttons call switchTab() from their
                    // own click handler; clicking the button keeps that path.
                    var sprintsTab = document.querySelector('#tab-bar .tab-btn[onclick*="sprints"]');
                    if (sprintsTab) sprintsTab.click();
                },
            }, ['Go to Sprints']),
        ]));
        var watchEl = el('p', { className: 'lw-muted lw-watch', text: 'Watching the launch window...' });
        resultEl.appendChild(watchEl);
        launched = true;
        submitBtn.hidden = true;
        backBtn.hidden = true;
        stepBtns.forEach(function (sb) { sb.disabled = Number(sb.getAttribute('data-step')) !== step; });
        byId('launch-summary').querySelectorAll('.lw-link-btn').forEach(function (eb) { eb.hidden = true; });
        byId('launch-cancel').textContent = 'Close';
        byId('launch-override-wrap').hidden = true;
        byId('launch-override-gate').checked = false;
        // The launched beads leave the Backlog: clear the selection and the
        // per-launch fields, so the next launch starts fresh.
        selectedRoots = [];
        nameTouched = false;
        branchTouched = false;
        suffixRandoms = [Math.random(), Math.random(), Math.random()];
        syncRowChecks();
        renderTray();
        watchLaunch(id, watchEl);
    }

    // Post-launch watch: a sprint that dies in its launch window must not
    // leave a green "Launched" line standing. Polls GET /api/sprints/:id for
    // about 70 seconds (the watchdog's launch-failed window is 60s),
    // stopping early on a definite answer or when the dialog closes.
    function watchLaunch(id, watchEl) {
        var deadline = Date.now() + 70000;
        function tick() {
            watchTimer = null;
            fetch('/api/sprints/' + encodeURIComponent(id)).then(function (res) {
                return res.json().catch(function () { return null; }).then(function (json) { return classifyLaunchProgress(res.status, json); });
            }).catch(function () { return { state: 'unknown' }; }).then(function (c) {
                if (c.state === 'failed') {
                    resultEl.className = 'lw-result lw-result-error';
                    clear(watchEl);
                    watchEl.className = 'lw-result-text';
                    watchEl.appendChild(document.createTextNode('Sprint ' + id + ' stopped during launch: ' + c.reason + '. '));
                    watchEl.appendChild(el('a', { href: '/sprints/' + encodeURIComponent(id) + '/log', target: '_blank', rel: 'noopener' }, ['Open its log']));
                    return;
                }
                if (c.state === 'ended') { watchEl.textContent = 'The sprint has already finished.'; return; }
                if (Date.now() >= deadline) {
                    watchEl.textContent = c.state === 'live' ? 'Running: it passed its launch window.' : '';
                    return;
                }
                if (dialog.open || dialog.hasAttribute('open')) watchTimer = setTimeout(tick, 4000);
            });
        }
        watchTimer = setTimeout(tick, 3000);
    }

    dialog.addEventListener('close', function () {
        if (watchTimer) { clearTimeout(watchTimer); watchTimer = null; }
    });

    renderTray();
}
/* c8 ignore stop */

/**
 * The wizard's embedded client script: the server-side validators and pure
 * helpers it shares with the server (each embedded by `.toString()`), then
 * launchWizardClient() called with its config.
 * @returns {string}
 */
function clientScriptSource() {
    const cfg = {
        roleOptions: FORM_ROLE_OPTIONS,
        goalOptions: GOAL_OPTIONS,
        defaultGoal: DEFAULT_GOAL,
        nameMax: SPRINT_NAME_MAX_LENGTH,
    };
    return [
        '(function () {',
        // Module-level names the embedded functions reference by bare name.
        'var GOAL_OPTIONS = ' + JSON.stringify(GOAL_OPTIONS) + ';',
        'var BRANCH_SUFFIX_CHARS = ' + JSON.stringify(BRANCH_SUFFIX_CHARS) + ';',
        'var BRANCH_NAME_PATTERN = new RegExp(' + JSON.stringify(BRANCH_NAME_PATTERN.source) + ');',
        validateBranchName.toString(),
        normalizeBranchForCompare.toString(),
        validateBranchPair.toString(),
        validateMaxCycles.toString(),
        validateBudget.toString(),
        validateSprintName.toString(),
        toPrintableAscii.toString(),
        defaultSprintName.toString(),
        slugForBranch.toString(),
        branchFromName.toString(),
        sanitizeForBranch.toString(),
        generateBranchName.toString(),
        buildLaunchRequestBody.toString(),
        formatLaunchError.toString(),
        fieldStep.toString(),
        summarizeScope.toString(),
        excludeFromRoots.toString(),
        classifyLaunchProgress.toString(),
        launchWizardClient.toString(),
        'launchWizardClient(' + JSON.stringify(cfg).replace(/</g, '\\u003c') + ');',
        '})();',
    ].join('\n');
}

/** The tray's and wizard's styles: the dashboard's tokens (DASHBOARD_CSS), plain CSS. */
const LAUNCH_CSS = `
#launch-form { margin: 14px -14px -14px; position: sticky; bottom: -14px; z-index: 5; }
.lw-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.lw-tray { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 16px; padding: 10px 14px; background: rgba(15, 15, 18, 0.97); border-top: 1px solid var(--border); border-radius: 0 0 6px 6px; }
.lw-tray-active { border-top-color: rgba(59, 130, 246, 0.55); box-shadow: 0 -6px 18px rgba(0, 0, 0, 0.35); }
.lw-tray-info { display: flex; align-items: center; gap: 10px; flex: 1 1 280px; min-width: 0; }
.lw-count { flex-shrink: 0; min-width: 28px; height: 28px; padding: 0 8px; border-radius: 14px; background: rgba(255,255,255,0.08); color: var(--text); font-weight: 700; font-size: 13px; display: inline-flex; align-items: center; justify-content: center; }
.lw-tray-active .lw-count { background: var(--accent); color: #fff; }
#launch-selected-issues { font-size: 12px; color: var(--text-muted); display: flex; flex-wrap: wrap; gap: 4px 6px; align-items: center; min-width: 0; line-height: 1.5; }
.lw-tray-label { color: var(--text); margin-right: 2px; }
.lw-chip { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 11px; padding: 1px 7px; border-radius: 10px; background: var(--accent-glow); color: #bfdbfe; border: 1px solid rgba(59,130,246,0.35); white-space: nowrap; }
.lw-chip-more { background: rgba(255,255,255,0.06); color: var(--text-muted); border-color: var(--border); font-family: inherit; }
.lw-tray-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.lw-tray .btn, .lw-dialog .btn { padding: 7px 14px; font-size: 13px; border-radius: 6px; min-height: 34px; }
.lw-primary { background: var(--accent); color: #fff; text-decoration: none; display: inline-flex; align-items: center; justify-content: center; }
.lw-dialog .btn:disabled, .lw-tray .btn:disabled { opacity: 0.45; cursor: not-allowed; }
#launch-form :focus-visible, .lw-dialog :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.lw-dialog { margin: auto; width: min(760px, calc(100vw - 24px)); max-height: min(88vh, 900px); padding: 0; border: 1px solid var(--border); border-radius: 10px; background: #111114; color: var(--text); box-shadow: 0 24px 60px rgba(0,0,0,0.6); overflow: hidden; }
.lw-dialog[open] { display: flex; }
.lw-dialog [hidden] { display: none !important; }
.lw-dialog::backdrop { background: rgba(0, 0, 0, 0.62); }
.lw-dialog form { display: flex; flex-direction: column; width: 100%; max-height: inherit; min-height: 0; }
.lw-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 18px 10px; }
.lw-head h2 { font-size: 17px; font-weight: 600; }
.lw-icon-close { background: transparent; border: 1px solid transparent; color: var(--text-muted); font-size: 22px; line-height: 1; width: 34px; height: 34px; border-radius: 6px; cursor: pointer; }
.lw-icon-close:hover { background: rgba(255,255,255,0.06); color: var(--text); }
.lw-steps { list-style: none; display: flex; gap: 6px; padding: 0 18px 12px; border-bottom: 1px solid var(--border); }
.lw-steps li { flex: 1 1 0; min-width: 0; }
.lw-step { width: 100%; display: flex; align-items: center; gap: 8px; background: transparent; border: none; border-bottom: 2px solid rgba(255,255,255,0.08); color: var(--text-muted); padding: 6px 2px 8px; font-size: 12px; cursor: pointer; text-align: left; }
.lw-step:disabled { cursor: default; opacity: 0.6; }
.lw-step-num { flex-shrink: 0; width: 22px; height: 22px; border-radius: 11px; display: inline-flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 700; background: rgba(255,255,255,0.08); color: var(--text-muted); }
.lw-step-text { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.lw-step-current .lw-step { color: var(--text); border-bottom-color: var(--accent); }
.lw-step-current .lw-step-num { background: var(--accent); color: #fff; }
.lw-step-done .lw-step { color: var(--text); border-bottom-color: rgba(16,185,129,0.6); }
.lw-step-done .lw-step-num { background: rgba(16,185,129,0.2); color: var(--success); }
.lw-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 16px 18px; }
.lw-body h3 { font-size: 15px; font-weight: 600; margin-bottom: 4px; }
.lw-body h3:focus { outline: none; }
.lw-lead { font-size: 13px; color: var(--text-muted); margin-bottom: 12px; line-height: 1.45; }
.lw-muted { color: var(--text-muted); font-size: 12px; }
.lw-beads, .lw-members { list-style: none; display: flex; flex-direction: column; gap: 8px; }
.lw-bead { display: flex; align-items: center; gap: 12px; padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px; background: rgba(255,255,255,0.02); }
.lw-bead-missing { border-color: rgba(245,158,11,0.5); }
.lw-bead-main { flex: 1; min-width: 0; }
.lw-bead-head { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
.lw-bead-id { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 12px; color: #93c5fd; }
.lw-bead-title { font-size: 14px; color: var(--text); overflow-wrap: anywhere; }
.lw-bead-meta { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; margin-top: 5px; }
.lw-badge { font-size: 10px; text-transform: uppercase; letter-spacing: 0.4px; padding: 1px 6px; border-radius: 4px; border: 1px solid var(--border); color: var(--text-muted); }
.lw-badge-pri { color: var(--text); }
.lw-pri-0, .lw-pri-1 { border-color: rgba(239,68,68,0.6); color: #fca5a5; }
.lw-pri-2 { border-color: rgba(245,158,11,0.6); color: #fcd34d; }
.lw-icon-btn, .lw-link-btn { background: transparent; border: 1px solid var(--border); color: var(--text-muted); border-radius: 6px; padding: 5px 10px; font-size: 12px; cursor: pointer; min-height: 30px; }
.lw-icon-btn:hover { color: var(--danger); border-color: rgba(239,68,68,0.5); }
.lw-link-btn { border: none; color: var(--accent); padding: 2px 4px; min-height: 0; text-decoration: underline; }
.lw-alerts { display: flex; flex-direction: column; gap: 8px; margin-top: 12px; }
.lw-alert { font-size: 12.5px; line-height: 1.45; padding: 9px 12px; border-radius: 8px; border: 1px solid; }
.lw-alert-warn { border-color: rgba(245,158,11,0.45); background: rgba(245,158,11,0.08); color: #fde68a; }
.lw-alert-info { border-color: rgba(59,130,246,0.4); background: rgba(59,130,246,0.08); color: #bfdbfe; }
.lw-row-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 8px; }
.lw-member { display: grid; grid-template-columns: auto 1fr auto 160px; align-items: center; gap: 10px; padding: 9px 12px; border: 1px solid var(--border); border-radius: 8px; }
.lw-member-on { border-color: rgba(59,130,246,0.55); background: var(--accent-glow); }
.lw-member-disabled { opacity: 0.6; }
.lw-member input[type=checkbox] { width: 16px; height: 16px; accent-color: var(--accent); }
.lw-member-label { display: flex; flex-direction: column; min-width: 0; cursor: pointer; }
.lw-member-name { font-size: 14px; overflow-wrap: anywhere; }
.lw-tray-note { display: block; flex-basis: 100%; margin-top: 4px; font-size: 12px; color: var(--accent); }
.lw-pill { font-size: 11px; padding: 2px 8px; border-radius: 10px; border: 1px solid; white-space: nowrap; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
.lw-pill-ok { color: var(--success); border-color: rgba(16,185,129,0.45); }
.lw-pill-warn { color: var(--warning); border-color: rgba(245,158,11,0.5); }
.lw-pill-muted { color: var(--text-muted); border-color: var(--border); }
.lw-dialog select, .lw-dialog input[type=text], .lw-dialog input[type=number] { width: 100%; background: #0b0b0d; color: var(--text); border: 1px solid rgba(255,255,255,0.16); border-radius: 6px; padding: 8px 10px; font-size: 14px; min-height: 36px; }
.lw-dialog select:disabled { opacity: 0.5; }
.lw-dialog input[aria-invalid=true] { border-color: var(--danger); }
.lw-field { display: flex; flex-direction: column; gap: 5px; margin-bottom: 14px; min-width: 0; }
.lw-field > label, .lw-goal legend { font-size: 12px; font-weight: 600; color: var(--text); }
.lw-field-row { display: grid; grid-template-columns: 1fr 1fr; gap: 0 14px; }
.lw-hint { font-size: 11.5px; color: var(--text-muted); display: flex; justify-content: space-between; gap: 8px; line-height: 1.4; }
.lw-field-error { font-size: 12px; color: #fca5a5; }
.lw-goal { border: none; display: flex; flex-direction: column; gap: 6px; margin-bottom: 14px; }
.lw-goal legend { margin-bottom: 6px; }
.lw-seg { display: inline-flex; border: 1px solid rgba(255,255,255,0.16); border-radius: 8px; overflow: hidden; width: fit-content; max-width: 100%; }
.lw-seg label { position: relative; }
.lw-seg input { position: absolute; opacity: 0; inset: 0; margin: 0; cursor: pointer; }
.lw-seg span { display: block; padding: 7px 16px; font-size: 13px; color: var(--text-muted); border-right: 1px solid rgba(255,255,255,0.1); }
.lw-seg label:last-child span { border-right: none; }
.lw-seg input:checked + span { background: var(--accent); color: #fff; }
.lw-seg input:focus-visible + span { outline: 2px solid #fff; outline-offset: -3px; }
.lw-advanced { border: 1px solid var(--border); border-radius: 8px; padding: 0 12px; }
.lw-advanced summary { cursor: pointer; padding: 10px 0; font-size: 13px; color: var(--text); }
.lw-advanced[open] { padding-bottom: 4px; }
.lw-check { display: flex; gap: 8px; align-items: flex-start; font-size: 13px; margin-bottom: 10px; line-height: 1.4; }
.lw-check input { margin-top: 2px; accent-color: var(--accent); }
.lw-summary { display: flex; flex-direction: column; border: 1px solid var(--border); border-radius: 8px; }
.lw-sum-row { display: grid; grid-template-columns: 110px 1fr; gap: 12px; padding: 9px 12px; border-bottom: 1px solid rgba(255,255,255,0.06); font-size: 13px; }
.lw-sum-row:last-child { border-bottom: none; }
.lw-sum-row dt { color: var(--text-muted); }
.lw-sum-row dd { overflow-wrap: anywhere; display: flex; justify-content: space-between; gap: 8px; align-items: baseline; min-width: 0; }
.lw-sum-row dd .lw-link-btn { flex-shrink: 0; white-space: nowrap; }
.lw-result { margin-top: 12px; font-size: 13px; }
.lw-result:empty { display: none; }
.lw-result-ok, .lw-result-error { padding: 12px; border-radius: 8px; border: 1px solid; }
.lw-result-ok { border-color: rgba(16,185,129,0.45); background: rgba(16,185,129,0.08); }
.lw-result-error { border-color: rgba(239,68,68,0.5); background: rgba(239,68,68,0.08); color: #fecaca; }
.lw-result-text { margin-bottom: 8px; line-height: 1.45; overflow-wrap: anywhere; }
.lw-result-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 4px; }
.lw-warnings { margin: 0 0 8px 18px; color: #fde68a; font-size: 12px; }
.lw-foot { display: flex; align-items: center; gap: 10px; padding: 12px 18px; border-top: 1px solid var(--border); background: rgba(255,255,255,0.02); }
.lw-foot-error { flex: 1; font-size: 12px; color: #fca5a5; min-width: 0; }
@media (max-width: 640px) {
  .lw-dialog { width: 100vw; max-width: 100vw; height: 100dvh; max-height: 100dvh; border-radius: 0; border: none; }
  .lw-steps { padding: 0 12px 10px; }
  .lw-step-text { display: none; }
  .lw-step-current .lw-step-text { display: inline; }
  .lw-step { justify-content: center; }
  .lw-step-current .lw-step { justify-content: flex-start; }
  .lw-steps li.lw-step-current { flex: 3 1 0; }
  .lw-head, .lw-body, .lw-foot { padding-left: 14px; padding-right: 14px; }
  .lw-member { grid-template-columns: auto 1fr; }
  .lw-member .lw-pill { grid-column: 2; justify-self: start; white-space: normal; overflow-wrap: anywhere; }
  .lw-member select { grid-column: 1 / -1; }
  .lw-field-row { grid-template-columns: 1fr; }
  .lw-sum-row { grid-template-columns: 1fr; gap: 2px; }
  .lw-tray { padding: 10px 12px; }
  .lw-tray-actions { width: 100%; }
  .lw-tray-actions .btn { flex: 1 1 auto; justify-content: center; }
  .lw-tray-actions #launch-open-wizard { flex: 2 1 100%; }
}
`;

/**
 * Renders the Launch Sprint section: the selection tray (sticky at the
 * bottom of the Backlog panel) and the launch wizard dialog. Pure and
 * dependency-free.
 * @returns {string}
 */
export function renderLaunchFormHtml() {
    const goalRadios = GOAL_OPTIONS.map((g, i) => {
        const id = i === 0 ? 'launch-goal-p1' : 'launch-goal-' + g.toLowerCase().replace(/[^a-z0-9]+/g, '-');
        return '<label><input type="radio" name="launch-goal" id="' + id + '" value="' + escapeHtml(g) + '"' +
            (g === DEFAULT_GOAL ? ' checked' : '') + '/><span>' + escapeHtml(g) + '</span></label>';
    }).join('');
    const stepNames = ['Review scope', 'Members and roles', 'Details', 'Confirm'];
    const steps = stepNames.map((label, i) =>
        '<li' + (i === 0 ? ' class="lw-step-current"' : '') + '><button type="button" class="lw-step" data-step="' + (i + 1) + '"' +
        (i === 0 ? ' aria-current="step"' : ' disabled') + '><span class="lw-step-num" aria-hidden="true">' + (i + 1) + '</span>' +
        '<span class="lw-step-text">' + escapeHtml(label) + '</span><span class="lw-sr"> (step ' + (i + 1) + ' of 4)</span></button></li>').join('');
    const field = (id, label, inputHtml, hintHtml, errField) =>
        '<div class="lw-field"><label for="' + id + '">' + label + '</label>' + inputHtml +
        (hintHtml ? '<div class="lw-hint" id="' + id + '-hint-wrap">' + hintHtml + '</div>' : '') +
        '<div class="lw-field-error" id="launch-err-' + errField + '" role="alert" hidden></div></div>';
    return (
        '<style>' + LAUNCH_CSS + '</style>' +
        '<div id="launch-tray" class="lw-tray" role="region" aria-label="Sprint selection">' +
        '<div class="lw-tray-info"><span id="launch-selected-count" class="lw-count" aria-hidden="true">0</span>' +
        '<div id="launch-selected-issues" aria-live="polite">No beads selected. Tick Backlog rows to choose the sprint\'s scope; ticking a parent selects its visible children.</div></div>' +
        '<div class="lw-tray-actions">' +
        '<button type="button" id="launch-select-all" class="btn btn-secondary">Select all shown</button>' +
        '<button type="button" id="launch-clear-selection" class="btn btn-secondary" disabled>Clear</button>' +
        '<button type="button" id="launch-open-wizard" class="btn lw-primary" aria-haspopup="dialog" aria-controls="launch-wizard" disabled>Launch sprint</button>' +
        '</div></div>' +
        '<dialog id="launch-wizard" class="lw-dialog" aria-labelledby="launch-wizard-title">' +
        '<form id="launch-sprint-form" method="dialog" novalidate>' +
        '<div class="lw-head"><h2 id="launch-wizard-title">Launch sprint</h2>' +
        '<button type="button" class="lw-icon-close" data-close aria-label="Close (Escape)">&times;</button></div>' +
        '<ol class="lw-steps">' + steps + '</ol>' +
        '<div class="lw-body">' +
        // Step 1
        '<section data-panel="1" aria-labelledby="launch-step-title-1">' +
        '<h3 id="launch-step-title-1" tabindex="-1">Review scope</h3>' +
        '<p class="lw-lead"><span id="launch-scope-count"></span>. The sprint works every open bead under these roots. Remove anything that should wait.</p>' +
        '<ul id="launch-scope-list" class="lw-beads"></ul>' +
        '<div id="launch-scope-warnings" class="lw-alerts"></div>' +
        '</section>' +
        // Step 2
        '<section data-panel="2" aria-labelledby="launch-step-title-2" hidden>' +
        '<h3 id="launch-step-title-2" tabindex="-1">Members and roles</h3>' +
        '<p class="lw-lead">Pick the fleet members this sprint may use. A role is optional: members without one serve any role. The backlog role is assigned by the supervisor.</p>' +
        '<div class="lw-row-head"><span id="launch-members-count" class="lw-muted">No members selected</span></div>' +
        '<div id="launch-members">Loading members...</div>' +
        '<div id="launch-members-note" class="lw-alert lw-alert-warn" role="note" style="margin-top:10px;" hidden></div>' +
        '</section>' +
        // Step 3
        '<section data-panel="3" aria-labelledby="launch-step-title-3" hidden>' +
        '<h3 id="launch-step-title-3" tabindex="-1">Details</h3>' +
        '<p class="lw-lead">The name labels the sprint on the dashboard, in the live view and in the pull request title.</p>' +
        field('launch-name', 'Sprint name',
            '<input id="launch-name" type="text" maxlength="' + SPRINT_NAME_MAX_LENGTH + '" autocomplete="off" aria-describedby="launch-name-hint-wrap launch-err-name"/>',
            '<span>Suggested from the selected beads. <button type="button" id="launch-name-reset" class="lw-link-btn">Use suggestion</button></span><span id="launch-name-count"></span>', 'name') +
        '<p class="lw-hint" id="launch-name-desc" hidden></p>' +
        '<div class="lw-field-row">' +
        field('launch-branch', 'Branch',
            '<input id="launch-branch" type="text" autocomplete="off" spellcheck="false" placeholder="feat/my-topic" aria-describedby="launch-branch-hint-wrap launch-err-branch"/>',
            '<span id="launch-branch-hint"></span>', 'branch') +
        field('launch-base', 'Base branch',
            '<input id="launch-base" type="text" autocomplete="off" spellcheck="false" placeholder="main" value="main" aria-describedby="launch-base-hint-wrap launch-err-base"/>',
            '<span>The branch the pull request targets.</span>', 'base') +
        '</div>' +
        '<fieldset class="lw-goal"><legend>Goal</legend><div class="lw-seg" aria-describedby="launch-goal-hint">' + goalRadios + '</div>' +
        '<div class="lw-hint" id="launch-goal-hint">The priorities that must be done for the sprint to pass. P1/P2 is the engine default.</div>' +
        '<div class="lw-field-error" id="launch-err-goal" role="alert" hidden></div></fieldset>' +
        '<details class="lw-advanced" id="launch-advanced"><summary>Advanced options</summary>' +
        '<div class="lw-field-row">' +
        field('launch-budget', 'Budget (USD)', '<input id="launch-budget" type="number" min="0" step="any" inputmode="decimal" placeholder="Unlimited" aria-describedby="launch-err-budget"/>', '', 'budget') +
        field('launch-max-cycles', 'Max cycles', '<input id="launch-max-cycles" type="number" min="1" step="1" inputmode="numeric" placeholder="Engine default (5)" aria-describedby="launch-err-maxCycles"/>', '', 'maxCycles') +
        '</div>' +
        '<label class="lw-check"><input id="launch-skip-regression" type="checkbox"/> <span>Skip the regression pass (integration tests still run; the PR body says it was skipped)</span></label>' +
        '</details>' +
        '</section>' +
        // Step 4
        '<section data-panel="4" aria-labelledby="launch-step-title-4" hidden>' +
        '<h3 id="launch-step-title-4" tabindex="-1">Confirm</h3>' +
        '<p class="lw-lead">Check the summary, then launch.</p>' +
        '<dl id="launch-summary" class="lw-summary"></dl>' +
        '<label class="lw-check" id="launch-override-wrap" style="margin-top:12px;" hidden><input id="launch-override-gate" type="checkbox"/> ' +
        '<span>Override relaunch gate (the prior incarnation of this issue ended in a reason flagged as unsafe to retry blindly)</span></label>' +
        '<div id="launch-result" class="lw-result" role="status" aria-live="polite"></div>' +
        '</section>' +
        '</div>' +
        '<div class="lw-foot">' +
        '<button type="button" id="launch-back" class="btn btn-secondary" hidden>Back</button>' +
        '<span id="launch-step-error" class="lw-foot-error" role="alert"></span>' +
        '<button type="button" class="btn btn-secondary" data-close id="launch-cancel">Cancel</button>' +
        '<button type="button" id="launch-next" class="btn lw-primary">Next</button>' +
        '<button type="submit" id="launch-submit" class="btn lw-primary" hidden>Launch sprint</button>' +
        '</div>' +
        '</form></dialog>' +
        '<script>' + clientScriptSource() + '</script>'
    );
}
