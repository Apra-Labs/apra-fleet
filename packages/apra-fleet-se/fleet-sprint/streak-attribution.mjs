// Doer streak attribution: pure decisions over the three views of a streak's
// beads -- the doer's own report, the backlog clone's read and the shared
// beads remote (verifyDoerStreakClosed's durability report in
// beads-children.mjs). phases/develop.mjs logs and acts on them; nothing here
// issues a command.
//
// Attribution itself always follows the SHARED REMOTE (the unclosed ids
// verifyDoerStreakClosed returns): a close that exists only in the backlog
// clone is not a close another clone, the reviewer or the integ runner will
// ever see.
//
// ASCII only.

/**
 * One loud line naming every bead whose doer report, backlog-clone read and
 * shared-remote read disagree, with what each side says and how it was
 * attributed. A side that was not read (no report after a dispatch error, a
 * remote that was not or could not be checked) is shown but never counted as
 * a disagreement. Returns null when every bead agrees.
 *
 * @param {{ streakIds: string[], report?: { closedIds?: unknown[] }|null, durability?: { localClosed?: string[], remoteClosed?: string[]|null, checked?: boolean }|null, unclosedIds: string[], where?: string }} opts
 * @returns {string|null}
 */
export function attributionMismatchLine({ streakIds, report, durability, unclosedIds, where = '' }) {
    const claimed = report && Array.isArray(report.closedIds) ? new Set(report.closedIds.map(String)) : null;
    const local = durability && Array.isArray(durability.localClosed) ? new Set(durability.localClosed) : null;
    const remote = durability && durability.checked && Array.isArray(durability.remoteClosed) ? new Set(durability.remoteClosed) : null;
    const say = (set, id) => (set === null ? null : (set.has(id) ? 'closed' : 'open'));
    const rows = [];
    for (const id of streakIds) {
        const sides = { agent: say(claimed, id), local: say(local, id), remote: say(remote, id) };
        const known = Object.values(sides).filter((v) => v !== null);
        if (new Set(known).size <= 1) continue;
        rows.push(
            `${id}: agent=${sides.agent || 'no-report'} local-clone=${sides.local || 'unread'} shared-remote=${sides.remote || 'unchecked'}` +
            ` -> attributed ${unclosedIds.includes(id) ? 'FAILED (open)' : 'closed'}`
        );
    }
    if (rows.length === 0) return null;
    return (
        `ATTRIBUTION MISMATCH${where ? ` ${where}` : ''} doer streak [${streakIds.join(', ')}]: the doer report, the backlog clone and the shared beads remote disagree -- ` +
        `${rows.join('; ')}. A close that is not on the shared remote is never counted as closed.`
    );
}

/**
 * The still-open beads whose work is verified present: the doer reported
 * VERIFY, named the bead in its report's closedIds, and the sprint branch tip
 * moved during the dispatch (its commits are on the branch). Excludes a bead
 * already closed in the backlog clone (that close only failed to reach the
 * remote, which verifyDoerStreakClosed already tried to publish) and a bead
 * the engine already closed once this run (`alreadyEngineClosed`), so a
 * reviewer reopen is reworked by a doer rather than re-closed in a loop.
 *
 * @param {{ report?: { status?: string, closedIds?: unknown[], blockedIds?: unknown[], liveEvidenceIds?: unknown[] }|null, unclosedIds: string[], durability?: { localClosed?: string[] }|null, tipBefore?: string|null, tipAfter?: string|null, alreadyEngineClosed?: Set<string> }} opts
 * @returns {string[]}
 */
export function verifiedPresentUnclosed({ report, unclosedIds, durability, tipBefore, tipAfter, alreadyEngineClosed = new Set() }) {
    if (!report || report.status !== 'VERIFY' || !Array.isArray(report.closedIds)) return [];
    if (!tipBefore || !tipAfter || tipBefore === tipAfter) return [];
    const claimed = new Set(report.closedIds.map(String));
    // A bead the same report also names as blocked or as needing live
    // evidence was left open on purpose: the report contradicts itself, so
    // the engine never closes it.
    const leftOpen = new Set([
        ...(Array.isArray(report.blockedIds) ? report.blockedIds : []),
        ...(Array.isArray(report.liveEvidenceIds) ? report.liveEvidenceIds : []),
    ].map(String));
    const localClosed = new Set((durability && durability.localClosed) || []);
    return unclosedIds.filter((id) => claimed.has(id) && !leftOpen.has(id) && !localClosed.has(id) && !alreadyEngineClosed.has(id));
}

/** Actor names that can be passed as a double-quoted `--actor` value on any member shell. */
const SAFE_ACTOR_RE = /^[A-Za-z0-9 ._@+-]+$/;

/**
 * The `bd close` an engine close issues on behalf of the bead's holder: bd
 * refuses a close by an actor other than the assignee, and --force is never
 * used. A holder name outside the safe set is omitted (the close then runs as
 * the backlog clone's own actor and may be refused, which is logged).
 *
 * @param {string} id
 * @param {string|null|undefined} holder
 * @returns {string}
 */
export function engineCloseCommand(id, holder) {
    return holder && SAFE_ACTOR_RE.test(holder) ? `bd close ${id} --actor "${holder}"` : `bd close ${id}`;
}
