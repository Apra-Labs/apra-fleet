// =============================================================================
// Verify close of a reviewer-reopened bead: new work on an implicated path is
// required.
//
// THE DEFECT. A reviewer (per-round Review, catch-up review or Re-Review)
// reopens a bead with a finding it reproduced. If every child of that bead is
// closed, it is routed straight back to Integration Test, and the integ runner
// can close it again on the very build the reviewer just rejected. HEAD may
// even have moved in between -- but only through engine metadata commits (the
// KB bible, the beads export), which are not a fix. Three cycles of
// "reopen, re-close on unchanged code" were observed in a real sprint.
//
// THE RULE. When a reviewer reopens a bead the engine records the commit the
// reviewer judged (its member's HEAD right after the review dispatch) as the
// bead's reopen sha. After an Integration Test dispatch, a verify-routed bead
// it closed that has a reopen sha is accepted only when at least one commit
// after that sha (reopenSha..HEAD on the integ runner's checkout, the build
// that was just verified) touches an IMPLICATED PATH. Otherwise the engine
// reopens it with a note naming the reopen sha and the reviewer finding,
// counts a verify gap, and does not count it as verified.
//
// IMPLICATED PATHS -- the chosen rule (option "all non-metadata paths"). An
// implicated path is ANY repository path except the engine-owned metadata
// paths in ENGINE_METADATA_PATH_PREFIXES: the KB bible directory (.fleet/) and
// the beads directory (.beads/, its JSONL export). The two alternatives were
// rejected:
//   - files named in the reviewer's reopen reason: reviewer prose names files
//     inconsistently (or not at all), so the rule would depend on wording;
//   - files changed by the commits that closed the bead's subtree: a real fix
//     often lands in a file the original work never touched (a shared helper,
//     a test), and that fix would be refused.
// The non-metadata rule is the strictest one that stays target-agnostic: the
// exclusion list names only paths this engine itself writes, never anything
// about the target repository's layout.
//
// AT THE CAP. The refusal counts in the same per-bead verifyGapCounts as a
// filed gap bug. When the count reaches the verify-gap limit the bead is
// escalated (phases/integ-test.mjs applyReopenedVerifyCloseGuard): a
// NEEDS-DECISION through the decisions channel when the run has one, or --
// with no decision channel -- the bead stays open as a carry-over
// (REOPENED_UNCHANGED) that names the reviewer finding and what to do; it is
// reported unfinished but does not force FAIL by itself. Never a silent close
// and never a bare stall.
//
// EXEMPT. The guard never applies where no commit on the bead is expected to
// answer the reopen: a verification-only bead (closed on evidence), a bead
// whose criteria went back to the planner (replan), a container whose reopen
// fix task is marked verification-only (its acceptance needs no code), and a
// bead with no code attributed to it this run (neither it nor a descendant,
// closed ones included, was worked on by a doer). An ordinary fix task closed
// with no commit does not clear the container's reopen.
//
// Everything in this file is pure; the git and bd commands are issued by
// phases/integ-test.mjs and runner.js.
// =============================================================================

/**
 * Path prefixes (repository-relative, forward slashes) the engine itself
 * writes as metadata. A commit touching only these is not new work.
 */
export const ENGINE_METADATA_PATH_PREFIXES = Object.freeze(['.fleet/', '.beads/']);

/** Marker the commit header lines of reopenCommitLogCommand() carry. */
const COMMIT_MARK = 'commit=';

const SHA_RE = /^[0-9a-f]{7,64}$/i;

/**
 * True when `path` is an implicated path: any non-empty path not under one of
 * the metadata prefixes.
 *
 * @param {string} path
 * @param {readonly string[]} [metadataPrefixes]
 * @returns {boolean}
 */
export function isImplicatedPath(path, metadataPrefixes = ENGINE_METADATA_PATH_PREFIXES) {
    const p = String(path || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!p) return false;
    return !metadataPrefixes.some((prefix) => p === prefix.replace(/\/$/, '') || p.startsWith(prefix));
}

/**
 * The git command listing every commit after `sinceSha` up to HEAD with the
 * paths it touched. Built in JS with no shell expansion, so it runs the same
 * on a POSIX or PowerShell member. `-m` lists a merge commit's paths too.
 *
 * @param {string} sinceSha
 * @returns {string}
 */
export function reopenCommitLogCommand(sinceSha) {
    if (!SHA_RE.test(String(sinceSha || ''))) throw new Error(`not a commit sha: ${JSON.stringify(sinceSha)}`);
    return `git log -m --name-only --format=${COMMIT_MARK}%H ${sinceSha}..HEAD`;
}

/**
 * Parses reopenCommitLogCommand()'s output. Output that is not in that shape
 * (a path line before any commit header) is reported as unparseable rather
 * than read as "no commits".
 *
 * @param {string} output
 * @returns {{ ok: true, commits: { sha: string, paths: string[] }[] } | { ok: false, reason: string }}
 */
export function parseReopenCommitLog(output) {
    const commits = [];
    let current = null;
    for (const raw of String(output ?? '').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        if (line.startsWith(COMMIT_MARK)) {
            const sha = line.slice(COMMIT_MARK.length).trim();
            if (!SHA_RE.test(sha)) return { ok: false, reason: `malformed commit header ${JSON.stringify(line)}` };
            current = { sha, paths: [] };
            commits.push(current);
            continue;
        }
        if (!current) return { ok: false, reason: `path line before any commit header: ${JSON.stringify(line)}` };
        current.paths.push(line);
    }
    return { ok: true, commits };
}

/**
 * The commits that touch at least one implicated path.
 *
 * @param {{ sha: string, paths: string[] }[]} commits
 * @param {readonly string[]} [metadataPrefixes]
 * @returns {{ sha: string, paths: string[] }[]}
 */
export function implicatedCommits(commits, metadataPrefixes = ENGINE_METADATA_PATH_PREFIXES) {
    return (commits || []).filter((c) => (c.paths || []).some((p) => isImplicatedPath(p, metadataPrefixes)));
}

/**
 * Records a reviewer reopen of `id`. The sha is filled in afterwards by
 * resolvePendingReopenShas() (the reopen callback is synchronous); a later
 * reopen of the same bead replaces the record, so the newest reviewer finding
 * is the one the guard checks against.
 *
 * @param {Map<string, object>} records mutated in place
 * @param {string} id
 * @param {{ reason?: string, site?: string, cycle?: number|string, member?: string|null }} [info]
 */
export function recordReviewerReopen(records, id, { reason = '', site = '', cycle = null, member = null } = {}) {
    records.set(String(id), {
        sha: null,
        pending: true,
        reason: typeof reason === 'string' ? reason.trim() : '',
        site: site || '',
        cycle,
        member,
    });
}

/**
 * Marks a recorded reviewer reopen as exempt from the guard, with the reason
 * logged when its next Integration Test close stands. Used where the finding
 * is not answered by a commit on the reopened bead itself: its acceptance
 * criteria were sent back to the planner (replan). A later reviewer reopen
 * records anew.
 *
 * @param {Map<string, object>} records mutated in place
 * @param {string} id
 * @param {string} why
 */
export function exemptReviewerReopen(records, id, why) {
    const rec = records && records.get(String(id));
    if (rec) rec.exempt = why;
}

/**
 * True when `id` or one of its descendants (by `.parent` in `rows`) is in
 * `workedOnIds` -- the beads a doer was dispatched on this run. A bead with
 * none has no code attributed to it in this run (a verification-only bead, a
 * container verified on its children's earlier work), so no commit can be
 * expected to answer a reopen of it.
 *
 * @param {string} id
 * @param {{ id: string, parent?: string|null }[]} rows
 * @param {Set<string>} workedOnIds
 * @returns {boolean}
 */
export function hasAttributedCode(id, rows, workedOnIds) {
    if (!(workedOnIds instanceof Set) || workedOnIds.size === 0) return false;
    const children = new Map();
    for (const r of rows || []) {
        if (!r || r.parent === undefined || r.parent === null || r.parent === '') continue;
        const p = String(r.parent);
        if (!children.has(p)) children.set(p, []);
        children.get(p).push(String(r.id));
    }
    const seen = new Set();
    const stack = [String(id)];
    while (stack.length > 0) {
        const cur = stack.pop();
        if (seen.has(cur)) continue;
        seen.add(cur);
        if (workedOnIds.has(cur)) return true;
        for (const c of children.get(cur) || []) stack.push(c);
    }
    return false;
}

/**
 * True when the newest reopen fix task directly under `id` (title starting
 * with `fixTitlePrefix`) is marked verification-only (`liveEvidenceLabel`): its
 * acceptance needs no code change, so no commit is expected to answer the
 * reopen of `id`. A fix task without that mark is ordinary work: closing it
 * with no commit does not clear the container's reopen.
 *
 * @param {string} id
 * @param {{ id: string, parent?: string|null, title?: string, labels?: string[] }[]} rows
 * @param {{ liveEvidenceLabel: string, fixTitlePrefix: string }} opts
 * @returns {boolean}
 */
export function hasNoCodeFixTask(id, rows, { liveEvidenceLabel, fixTitlePrefix }) {
    // Only the newest fix task speaks for the current reopen: an older
    // verification-only one, from an earlier reopen, does not exempt a later
    // finding.
    let newest = null;
    for (const r of rows || []) {
        if (!r || String(r.parent ?? '') !== String(id)) continue;
        if (typeof r.title !== 'string' || !r.title.startsWith(fixTitlePrefix)) continue;
        if (!newest || String(r.created_at ?? '') >= String(newest.created_at ?? '')) newest = r;
    }
    return !!newest && Array.isArray(newest.labels) && newest.labels.includes(liveEvidenceLabel);
}

/**
 * Why a reviewer-reopened bead's Integration Test close stands without a new
 * commit, or null when the guard applies. Exempt: a verification-only bead
 * (`liveEvidenceLabel`: its acceptance is evidence, not code), a record
 * marked by exemptReviewerReopen (replan), a container whose reopen fix task
 * is verification-only (`noCodeFixTask`), and a bead with no code attributed
 * to it this run (`hasCode` false).
 *
 * @param {{ bead?: { labels?: string[] }|null, record: object, hasCode?: boolean, noCodeFixTask?: boolean, liveEvidenceLabel: string }} opts
 * @returns {string|null}
 */
export function reopenGuardExemption({ bead, record, hasCode = true, noCodeFixTask = false, liveEvidenceLabel }) {
    if (bead && Array.isArray(bead.labels) && bead.labels.includes(liveEvidenceLabel)) {
        return 'it is a verification-only bead, closed on evidence, not code';
    }
    if (record && typeof record.exempt === 'string' && record.exempt) return record.exempt;
    if (noCodeFixTask) return 'its reopen fix task is verification-only: the finding needs no code change';
    if (!hasCode) return 'no code is attributed to it in this run, so no commit is expected to answer the reopen';
    return null;
}

/**
 * Fills in the reopen sha of every pending record from `readHead(member)`
 * (one read per member). A read that yields no sha leaves the record without
 * one; the guard then cannot check it and says so.
 *
 * @param {Map<string, object>} records mutated in place
 * @param {(member: string|null) => Promise<string|null>} readHead
 * @returns {Promise<string[]>} ids whose sha could not be read
 */
export async function resolvePendingReopenShas(records, readHead) {
    const unresolved = [];
    const byMember = new Map();
    for (const [id, rec] of records) {
        if (!rec || !rec.pending) continue;
        const key = rec.member ?? null;
        if (!byMember.has(key)) {
            let sha = null;
            try {
                sha = await readHead(key);
            } catch {
                sha = null;
            }
            byMember.set(key, SHA_RE.test(String(sha || '')) ? String(sha) : null);
        }
        rec.sha = byMember.get(key);
        rec.pending = false;
        if (!rec.sha) unresolved.push(id);
    }
    return unresolved;
}

/**
 * The note appended to a bead the guard reopened.
 *
 * @param {{ id: string, record: { sha: string, reason: string, site: string }, cycle: number|string, gapCount: number, limit: number }} o
 * @returns {string}
 */
export function reopenRefusalNote({ record, cycle, gapCount, limit }) {
    const finding = record.reason ? ` Reviewer finding: ${record.reason}` : '';
    return `[fleet-sprint C${cycle}] Integration Test closed this bead, but no commit after the reviewer reopen at ` +
        `${record.sha}${record.site ? ` (${record.site})` : ''} touches a non-metadata path, so the close was refused and the ` +
        `bead reopened (verify gap ${gapCount}/${limit}).${finding} A note or evidence alone does not clear a reviewer ` +
        `reopen: address the finding with a code change.`;
}

/**
 * The guard's scope readers (hasCode, noCodeFixTask) over ONE read of the
 * sprint scope with every status: a verify-routed container's children are
 * all closed by definition, so an open-only read would make every container
 * look code-free and exempt.
 *
 * @param {{ bdListScoped: (args: string) => Promise<object[]>, workedOnIds: Set<string>, liveEvidenceLabel: string, fixTitlePrefix: string }} opts
 * @returns {{ hasCode: (id: string) => Promise<boolean>, noCodeFixTask: (id: string) => Promise<boolean> }}
 */
export function reopenGuardScopeReaders({ bdListScoped, workedOnIds, liveEvidenceLabel, fixTitlePrefix }) {
    let rows = null;
    const scope = async () => { if (rows === null) rows = await bdListScoped(''); return rows; };
    return {
        hasCode: async (id) => hasAttributedCode(id, await scope(), workedOnIds),
        noCodeFixTask: async (id) => hasNoCodeFixTask(id, await scope(), { liveEvidenceLabel, fixTitlePrefix }),
    };
}
