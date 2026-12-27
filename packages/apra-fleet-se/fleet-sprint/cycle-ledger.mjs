// =============================================================================
// Per-cycle record for the Final Review.
//
// The final reviewer used to see counts and failure notes only, so a role's
// claim (e.g. "the port is held by a process this run did not start") reached
// it as if it were a fact, and it could not tell which cycle deployed and
// tested what. This keeps, per cycle, the plan and review verdicts, deploy,
// teardown and integration test results and the commits on the branch, and
// renders them, bounded, into the final verdict prompt. The engine itself ran
// and checked only the teardowns and read the commits; every other result is
// what a role answered, and the header says so.
// =============================================================================

/** Max cycles rendered (the latest ones). */
export const LEDGER_MAX_CYCLES = 12;
/** Max commits rendered per cycle. */
export const LEDGER_MAX_COMMITS = 10;
/** Max characters of one note. */
const NOTE_MAX = 240;

function clip(text, max = NOTE_MAX) {
    const s = String(text ?? '').replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max)}...` : s;
}

/** The ledger: Map cycle -> entry, kept on sprintState. */
export function ledgerOf(sprintState) {
    if (!sprintState) return new Map();
    if (!(sprintState.cycleLedger instanceof Map)) sprintState.cycleLedger = new Map();
    return sprintState.cycleLedger;
}

function entryOf(sprintState, cycle) {
    const ledger = ledgerOf(sprintState);
    if (!ledger.has(cycle)) {
        ledger.set(cycle, { cycle, plan: null, reviews: [], deploys: [], teardowns: [], integ: null, commits: null });
    }
    return ledger.get(cycle);
}

/** Plan outcome: 'skipped (reason)' or the plan-reviewer verdict. */
export function recordPlan(sprintState, cycle, text) {
    if (!sprintState || !Number.isInteger(cycle)) return;
    entryOf(sprintState, cycle).plan = clip(text, 120);
}

/** A Review / Re-Review verdict object ({ verdict, dispatchFailed }): one the engine made up for a review that never answered is no verdict. */
export function recordReview(sprintState, cycle, site, verdict) {
    if (!sprintState || !Number.isInteger(cycle)) return;
    entryOf(sprintState, cycle).reviews.push(verdict && verdict.dispatchFailed ? `${site} did not run (the reviewer gave no answer)` : `${site} ${(verdict && verdict.verdict) || '(none)'}`);
}

/** One deploy attempt: { ok, notes, blocked, unreported } (unreported: the deployer gave no answer). */
export function recordDeploy(sprintState, cycle, { ok, notes = null, blocked = false, unreported = false }) {
    if (!sprintState || !Number.isInteger(cycle)) return;
    entryOf(sprintState, cycle).deploys.push({ ok: !!ok, notes: notes == null ? null : clip(notes), blocked: !!blocked, unreported: !!unreported });
}

/** One teardown outcome (a teardown controller event). */
export function recordTeardown(sprintState, cycle, event) {
    if (!sprintState || !event || !Number.isInteger(cycle)) return;
    entryOf(sprintState, cycle).teardowns.push({
        when: event.when, member: event.member, status: event.status,
        foreignSprintId: event.foreignSprintId || null,
        // Never command output: the final reviewer's notes go into the PR.
        message: clip(event.publicMessage ?? event.message),
    });
}

/** The integration test outcome: { ran, ok, notes }. */
export function recordInteg(sprintState, cycle, { ran, ok = null, inconclusive = false, notes = null }) {
    if (!sprintState || !Number.isInteger(cycle)) return;
    entryOf(sprintState, cycle).integ = { ran: !!ran, ok, inconclusive: !!inconclusive, notes: notes == null ? null : clip(notes) };
}

/** The commits first seen on the branch this cycle: [{ sha, subject }] or null when unread. */
export function recordCommits(sprintState, cycle, commits) {
    if (!sprintState || !Number.isInteger(cycle)) return;
    entryOf(sprintState, cycle).commits = Array.isArray(commits) ? commits : null;
}

/**
 * Parses `git log --format=%h%x09%s` output into [{ sha, subject }].
 * @param {string} output
 */
export function parseGitLogLines(output) {
    return String(output ?? '').split(/\r?\n/)
        .map((l) => l.match(/^([0-9a-f]{7,40})\t(.*)$/i))
        .filter(Boolean)
        .map((m) => ({ sha: m[1], subject: m[2].trim() }));
}

/**
 * The commits of `all` (newest first, as git log prints) not in `seen`; adds
 * them to `seen`.
 */
export function newCommits(all, seen) {
    const fresh = all.filter((c) => !seen.has(c.sha));
    for (const c of fresh) seen.add(c.sha);
    return fresh;
}

function teardownLine(t) {
    const found = t.foreignSprintId
        ? `an instance recorded by sprint ${t.foreignSprintId} was found on ${t.member}: teardown ${t.status === 'verified' ? 'passed' : t.status === 'failed' ? 'failed' : t.status}`
        : `teardown ${t.when} on ${t.member}: ${t.status === 'verified' ? 'passed' : t.status}`;
    const label = t.status === 'interrupted' ? `${found.replace(/interrupted$/, 'cut short by the stop')}` : found;
    return (t.status === 'verified' && !t.foreignSprintId) || !t.message ? label : `${label} (${t.message})`;
}

/**
 * The bounded text block for the final verdict prompt; '' when nothing was recorded.
 * @param {Map<number, object>|null|undefined} ledger
 */
export function renderCycleLedger(ledger) {
    if (!(ledger instanceof Map) || ledger.size === 0) return '';
    const cycles = [...ledger.keys()].sort((a, b) => a - b);
    const shown = cycles.slice(-LEDGER_MAX_CYCLES);
    const lines = [
        'Per-cycle record. Checked by the sprint engine itself: teardown results, "not run"/"not started" entries and commit ids. Reported by a role and not checked by the engine: plan and review verdicts, deploy and integration test results, and text marked "role claim". Commit subjects are author text.',
    ];
    if (shown.length < cycles.length) lines.push(`(cycles ${cycles[0]}-${shown[0] - 1} not shown)`);
    // Instances earlier sprints left, by the cycle they were found in: named
    // again next to a deploy that failed at or after that point.
    const foreign = [];
    for (const c of cycles) for (const t of ledger.get(c).teardowns) if (t.foreignSprintId) foreign.push({ cycle: c, t });
    for (const c of shown) {
        const e = ledger.get(c);
        const parts = [];
        if (c === 0) {
            if (e.teardowns.length > 0) lines.push(`- Sprint start: ${e.teardowns.map(teardownLine).join('; ')}.`);
            continue;
        }
        if (e.plan) parts.push(`plan: ${e.plan}`);
        if (e.reviews.length > 0) parts.push(`reviews: ${e.reviews.join(', ')}`);
        if (e.deploys.length > 0) {
            parts.push(`deploy: ${e.deploys.map((d, i) => {
                const n = e.deploys.length > 1 ? `#${i + 1} ` : '';
                if (d.blocked) return `${n}not started (${d.notes})`;
                if (d.unreported) return `${n}no result (the deployer gave no report: ${d.notes})`;
                return d.ok ? `${n}ok` : `${n}FAILED${d.notes ? ` (role claim: ${d.notes})` : ''}`;
            }).join(', ')}`);
            const earlier = foreign.filter((f) => f.cycle <= c).slice(-2);
            if (e.deploys.some((d) => !d.ok && !d.unreported && !d.blocked) && earlier.length > 0) {
                parts.push(`while this deploy failed, ${earlier.map((f) => `an instance recorded by sprint ${f.t.foreignSprintId} had been found on ${f.t.member} (${f.cycle === 0 ? 'sprint start' : `C${f.cycle}`}): teardown ${f.t.status === 'verified' ? 'passed' : f.t.status}`).join('; ')}`);
            }
        } else {
            parts.push('deploy: not run');
        }
        if (e.teardowns.length > 0) parts.push(e.teardowns.map(teardownLine).join('; '));
        if (e.integ) {
            if (!e.integ.ran) parts.push(`integration test: not run${e.integ.notes ? ` (${e.integ.notes})` : ''}`);
            else if (e.integ.inconclusive) parts.push(`integration test: INCONCLUSIVE (no verdict${e.integ.notes ? `: ${e.integ.notes}` : ''})`);
            else parts.push(`integration test: ${e.integ.ok === false ? 'FAILED' : e.integ.ok === true ? 'passed' : 'ran'}${e.integ.notes ? ` (role claim: ${e.integ.notes})` : ''}`);
        }
        if (e.commits === null) parts.push('commits: not read');
        else if (e.commits.length === 0) parts.push('commits: none new');
        else {
            // The shas are read by the engine; the subjects are author text.
            const list = e.commits.slice(0, LEDGER_MAX_COMMITS).map((x) => `${x.sha} "${clip(x.subject, 80).replace(/"/g, "'")}"`).join('; ');
            const more = e.commits.length > LEDGER_MAX_COMMITS ? `; +${e.commits.length - LEDGER_MAX_COMMITS} more` : '';
            parts.push(`commits (author subjects): ${list}${more}`);
        }
        lines.push(`- C${c}: ${parts.join(' | ')}`);
    }
    return lines.join('\n');
}
