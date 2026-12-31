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
// with no decision channel -- a carry-over (REOPENED_UNCHANGED) that forces
// the sprint verdict to FAIL and names the reviewer finding. Never a silent
// close and never a bare stall.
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
