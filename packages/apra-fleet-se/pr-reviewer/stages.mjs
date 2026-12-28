// The review as stages: sort the files into groups, review and check each group on its own, look at the
// merge, then join everything into one review. Reviewing groups only reads, so two run at a time, each
// on its own member.
import fs from 'node:fs';
import path from 'node:path';
import { SessionError } from './sessions.mjs';
import { WRAP_UP_S, promptOf, schemaOf } from './review.mjs';

/** Most serious first. */
export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'nit'];
export const MAX_PARALLEL = 2; // the machine that answers cannot serve more sessions well
const JOIN_SHARE = 0.25; // of the time limit, kept free for joining the parts
const SMALL_CHANGE = 200; // changed lines that need no sorting into groups

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Makes sure that every file is in exactly one group, whatever the model answered. */
export function completeGroups(groups, files) {
    const left = new Set(files);
    const out = [];
    for (const g of groups) {
        const mine = g.files.filter((f) => left.delete(f));
        if (mine.length) out.push({ name: g.name, files: mine });
    }
    if (left.size) out.push({ name: 'Other files', files: [...left] });
    return out;
}

/** Runs the jobs, one at a time on each member. A job that fails returns null and is tried once more, on the other member if there is one. */
export async function runJobs({ jobs, members, parallel, log }) {
    const queue = [...jobs];
    const results = new Map(jobs.map((j) => [j.name, null]));
    let fatal = null;
    // Both members finish what they are doing before this returns, so that no session is left running.
    const working = new Set(members.slice(0, MAX_PARALLEL));
    await parallel([...working], async (member) => {
        while (!fatal) {
            // When the other member is still working, it takes what failed here.
            const next = queue.findIndex((j) => j.failedOn !== member || working.size === 1);
            if (next < 0) break;
            const [job] = queue.splice(next, 1);
            try {
                results.set(job.name, await job.run(member));
            } catch (err) {
                if (err instanceof SessionError) { fatal ??= err; return; }
                log(`${job.name} failed: ${err.message.slice(0, 300)}`);
                if (!job.failedOn) queue.push({ ...job, failedOn: member });
            }
        }
        working.delete(member);
    });
    if (fatal) throw fatal;
    return results;
}

/**
 * @param {object[]} [options.concerns] - filled with safety concerns as they are found, for when a later step fails
 * @returns {Promise<{ review: object, merge: object|null, parts: object[], dropped: object[], findingsCheck: 'done'|'not-needed'|'failed', incomplete: boolean }>}
 */
export async function reviewPullRequest({ steps, request, layout, members, parallel, log = () => {}, concerns = [] }) {
    const pr = { title: request.title, description: request.body || '(no description)', author: request.author, commits: request.commits ?? [] };
    const places = { code: layout.code, projectDocs: layout.projectDocs };
    const { prSource } = request;
    if (!['internal', 'external'].includes(prSource)) throw new Error('the request does not say whether the pull request is internal or external');
    const outside = prSource === 'external';
    const known = { ciStatus: request.ciStatus || 'unknown' };
    const failedTests = request.failedTests?.length ? { failedTests: request.failedTests.join('\n') } : {};
    const keepFree = steps.limitSeconds * JOIN_SHARE;
    const limits = [];
    let incomplete = false; // something that should have been looked at was not

    // Tries to disprove findings in a session that did not write them.
    async function check(member, label, { diff, findings, openQuestions = [], last = false, ...more }) {
        const { result } = await steps.step('apra-pr-checker', label, promptOf('Check these findings before they are posted.', { ...places, diff, ...known, ...more }, {
            pr, ...failedTests, findings: findings.map((f, i) => ({ number: i + 1, ...f })),
            ...(openQuestions.length ? { openQuestions: openQuestions.map((question, i) => ({ number: i + 1, question })) } : {}),
        }), { member, schema: schemaOf('apra-pr-checker'), keepFree: last ? 0 : keepFree, wrapUp: WRAP_UP_S.check });
        const verdicts = new Map(result.verdicts.map((v) => [v.number, v]));
        const kept = [];
        const dropped = [];
        findings.forEach((f, i) => {
            const v = verdicts.get(i + 1);
            if (!v || v.verdict === 'refuted') dropped.push({ ...f, verdict: v ?? null });
            else kept.push({ ...f, problem: v.correctedProblem ?? f.problem, suggestion: v.correctedSuggestion ?? f.suggestion, confidence: v.verdict === 'confirmed' ? f.confidence : 'low', causedByPr: v.causedByPr });
        });
        const answers = new Map((result.answers ?? []).map((a) => [a.number, a.answer]));
        return { kept, dropped, answers: openQuestions.map((question, i) => ({ question, answer: answers.get(i + 1) ?? 'not answered' })) };
    }

    // 1. Sort the files into groups.
    let groups = [{ name: 'The whole change', files: layout.files }];
    if (layout.files.length > 2 && layout.fileDiffs.reduce((n, d) => n + d.lines, 0) > SMALL_CHANGE) {
        try {
            const { result } = await steps.step('apra-pr-file-grouper', 'group files', promptOf('Sort these files into groups.', {}, { pr: { title: pr.title, description: pr.description }, 'changed files': layout.fileDiffs.map((d) => `${d.file} (${plural(d.lines, 'changed line')})`).join('\n') }), { member: members[0], schema: schemaOf('apra-pr-file-grouper'), keepFree });
            groups = completeGroups(result.groups, layout.files);
        } catch (err) {
            if (err instanceof SessionError) throw err;
            log(`group files failed, so the change is reviewed as one part: ${err.message.slice(0, 300)}`);
        }
    }
    const size = (g) => layout.fileDiffs.filter((d) => g.files.includes(d.file)).reduce((n, d) => n + d.lines, 0);
    groups = groups.map((g) => ({ ...g, lines: size(g) })).sort((a, b) => b.lines - a.lines);
    log(`${plural(groups.length, 'part')}: ${groups.map((g) => `${g.name} (${plural(g.files.length, 'file')}, ${plural(g.lines, 'line')})`).join('; ')}`);

    // 2. Review each group and check what was found, and 3. look at the merge. Two at a time.
    const jobs = groups.map((group, i) => ({
        name: `part ${i + 1}`,
        run: async (member) => {
            const diff = path.join(layout.out, `part-${i + 1}.diff`);
            fs.writeFileSync(diff, layout.fileDiffs.filter((d) => group.files.includes(d.file)).map((d) => d.text).join('\n'));
            const { result: found, cutShort } = await steps.step('apra-pr-part-reviewer', `part ${i + 1}`, promptOf('Review this part of a pull request.', { ...places, diff, history: layout.history, prSource, ...known }, {
                pr, ...failedTests, part: { name: group.name, files: group.files }, otherParts: groups.filter((g) => g !== group).flatMap((g) => g.files).join('\n') || 'none',
            }), { member, schema: schemaOf('apra-pr-part-reviewer'), keepFree, wrapUp: WRAP_UP_S.part });
            concerns.push(...found.safety.concerns);
            if (cutShort) { incomplete = true; found.limits.push('The time for this part ran out before everything was looked at.'); }
            const part = { ...group, ...found, kept: [], dropped: [], answers: [], checked: true };
            if (!found.findings.length && !found.openQuestions.length) return part;
            try {
                return { ...part, ...(await check(member, `check of part ${i + 1}`, { diff, findings: found.findings, openQuestions: found.openQuestions })) };
            } catch (err) {
                if (err instanceof SessionError) throw err;
                log(`check of part ${i + 1} failed: ${err.message.slice(0, 300)}`);
                return { ...part, dropped: found.findings.map((f) => ({ ...f, verdict: null })), checked: false };
            }
        },
    }));
    if (layout.merge) {
        const { behind, conflicts, ...folders } = layout.merge;
        jobs.push({
            name: 'when merged',
            run: async (member) => {
                const { result, cutShort } = await steps.step('apra-pr-merge-checker', 'when merged', promptOf('Check what happens when this pull request is merged.', { ...places, diff: layout.diff, ...folders }, { pr, conflicts: conflicts.join('\n') || 'none' }), { member, schema: schemaOf('apra-pr-merge-checker'), keepFree, wrapUp: WRAP_UP_S.part });
                if (cutShort) { incomplete = true; result.limits.push('The time ran out before everything about merging was looked at.'); }
                const findings = result.findings.map((f) => ({ ...f, whenMerged: true }));
                if (!findings.length) return { ...result, kept: [], dropped: [] };
                return { ...result, ...(await check(member, 'check of when merged', { diff: layout.diff, merged: folders.merged, targetChanges: folders.targetChanges, findings })) };
            },
        });
    }
    const results = await runJobs({ jobs, members, parallel, log });
    const parts = groups.map((g, i) => results.get(`part ${i + 1}`)).filter(Boolean);
    if (!parts.length) throw new Error('no part of the change could be reviewed');
    groups.forEach((g, i) => { if (!results.get(`part ${i + 1}`)) limits.push(`This part could not be reviewed: ${g.files.join(', ')}`); });
    const met = results.get('when merged');
    if (layout.merge && !met) limits.push('Whether it still works with the newest target branch was not looked at.');
    if (parts.length < groups.length || (layout.merge && !met)) incomplete = true;
    // The summary was written before the check, so it may tell of a problem that did not hold.
    const merge = layout.merge ? { behind: layout.merge.behind, conflicts: layout.merge.conflicts, ...(met ? { resolutions: met.conflicts, ...(met.dropped.length ? {} : { outcome: met.outcome, summary: met.summary }) } : {}) } : null;
    if (met) limits.push(...met.limits);
    const checked = [...parts, ...(met ? [met] : [])].flatMap((p) => p.kept);
    const dropped = [...parts, ...(met ? [met] : [])].flatMap((p) => p.dropped);

    // 4. Join the parts into one review.
    const { result: review, cutShort } = await steps.step('apra-pr-reviewer', 'review', promptOf('Write the review of this pull request.', {
        ...places, diff: layout.diff, history: layout.history, ...(layout.discussion ? { discussion: layout.discussion } : {}), prSource, ...known,
    }, {
        pr, ...failedTests,
        // Their safety concerns stay out: they are private, and this step writes the public text.
        parts: parts.map(({ name, files, summary, goodPoints, tests, answers, limits: l, runsInCi }) => ({ name, files, summary, goodPoints, tests, answers, limits: l, ...(outside && runsInCi ? { runsInCi } : {}) })),
        ...(merge ? { whenMerged: merge } : {}),
        checkedFindings: checked.map((f, i) => ({ number: i + 1, ...f })),
        ...(dropped.some((d) => d.verdict) ? { disproved: dropped.filter((d) => d.verdict).map(({ file, line, title, verdict }) => ({ file, line, title, why: verdict.evidence })) } : {}),
        ...(request.earlierFindings?.length ? { earlierFindings: request.earlierFindings } : {}),
    }), { member: members[0], schema: schemaOf('apra-pr-reviewer'), keepFree: steps.limitSeconds * 0.05, wrapUp: WRAP_UP_S.review });
    concerns.push(...review.safety.concerns);
    if (cutShort) { incomplete = true; limits.push('The time for joining the parts ran out before everything was looked at.'); }

    // What was checked keeps its facts, and nothing that held disappears without a reason.
    const own = [];
    const used = new Set(review.leftOut.map((l) => l.number));
    const findings = [];
    for (const { from, ...f } of review.findings) {
        const sources = from.map((n) => checked[n - 1]).filter(Boolean);
        from.forEach((n) => used.add(n));
        if (sources.length) findings.push({ ...f, causedByPr: sources.some((s) => s.causedByPr), ...(sources.every((s) => s.onlyInTarget) ? { onlyInTarget: true } : {}) });
        else own.push(f);
    }
    checked.forEach((f, i) => { if (!used.has(i + 1)) { log(`finding ${i + 1} was lost while joining, put back: ${f.title}`); findings.push(f); } });
    let findingsCheck = checked.length || dropped.length ? 'done' : 'not-needed';
    if (own.length) {
        try {
            const r = await check(members[0], 'last check', { diff: layout.diff, findings: own, last: true });
            findings.push(...r.kept); dropped.push(...r.dropped); findingsCheck = 'done';
        } catch (err) {
            if (err instanceof SessionError) throw err;
            log(`last check failed: ${err.message.slice(0, 300)}`);
            dropped.push(...own.map((f) => ({ ...f, verdict: null })));
        }
    }
    const unchecked = dropped.filter((d) => !d.verdict).length;
    if (unchecked) limits.push(`${plural(unchecked, 'possible finding is', 'possible findings are')} not shown, because the check did not get to ${unchecked === 1 ? 'it' : 'them'}.`);
    if (unchecked) incomplete = true;
    if (unchecked && !findings.length) findingsCheck = 'failed';
    limits.push(...layout.notReviewed.map((f) => `Generated or recorded data, not reviewed: ${f}`));

    const seen = new Set();
    const safety = { level: concerns.length ? 'suspected' : 'none', concerns: concerns.filter((c) => { const k = `${c.file}:${c.line}`; return !seen.has(k) && seen.add(k); }) };
    // Nobody is told that CI can run on what was not read, or on what looks deliberate. The text does not say which.
    if (outside && review.beforeCi && (concerns.length || incomplete || layout.notReviewed.length)) review.beforeCi.advice = 'look_first';
    findings.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
    return {
        review: { ...review, findings, safety, limits: [...review.limits, ...limits] }, merge, dropped, findingsCheck, incomplete, leftOut: review.leftOut,
        parts: parts.map(({ name, files, findings: f, kept, dropped: d }) => ({ name, files, suspected: f.length, held: kept.length, dropped: d.length })),
    };
}
