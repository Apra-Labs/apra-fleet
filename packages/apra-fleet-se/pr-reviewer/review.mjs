// The steps of a review. Each step is one agent() call and one new session on the member.
// The member decides which model answers; nothing here depends on it.
import fs from 'node:fs';
import path from 'node:path';
import { resolveSchemasDir } from './schemas-dir.mjs';
import { SessionError, assertNewSession, readSession, toolProblems, toolSummary } from './sessions.mjs';

const MAX_TURNS = 300;
const SILENCE_S = 2700; // a session that does nothing for this long is stuck; the fleet server stops it
const CHECK_SHARE = 0.22; // of the time limit, kept free for checking the findings
const MERGE_SHARE = 0.18; // and for the step about merging
// Of each step, kept free for handing in the answer when the time is up. Writing a whole review can take
// a slow model many minutes; a list of verdicts is short.
const WRAP_UP_S = { review: 600, merge: 300, check: 240 };
const OUT_OF_ROOM = new Set(['max_total_time', 'max_turns_exhausted']);

const schemaOf = (role) => JSON.parse(fs.readFileSync(path.join(resolveSchemasDir(), `${role}-output.json`), 'utf8'));
const show = (data) => Object.entries(data).map(([k, v]) => `${k}:\n${typeof v === 'string' ? v : JSON.stringify(v, null, 1)}`).join('\n\n');

export function createSteps({ agent, member, ledger, projectsDir, limitMinutes, log = () => {}, now = Date.now, tier = 'premium' }) {
    const start = now();
    const sessions = [];
    const secondsLeft = () => Math.floor(limitMinutes * 60 - (now() - start) / 1000);

    async function step(role, label, prompt, { schema, keepFree = 0, wrapUp = 0 } = {}) {
        const left = secondsLeft() - keepFree;
        if (left < 60) throw new Error(`the review did not finish within ${limitMinutes} minutes`);
        const begunAt = now();
        const ids = [];
        log(`${label}: started`);
        const canWrapUp = wrapUp > 0 && left > 2 * wrapUp;
        const ask = (text, seconds, extra) => agent(text, {
            member_name: member, agentType: role, label, model: tier, schema, max_turns: MAX_TURNS,
            timeout_s: Math.min(SILENCE_S, seconds), max_total_s: seconds, ...extra,
            onSessionId: (id) => { if (!ids.includes(id)) ids.push(id); },
        });
        let result;
        let cutShort = false;
        try {
            // Always a new session. Only two things continue it, both by its exact id: the engine's repair
            // of an answer, and the wrap-up below.
            result = await ask(prompt, canWrapUp ? left - wrapUp : left, { resume: false });
        } catch (err) {
            const id = err.details?.sessionId;
            if (!canWrapUp || !id || !OUT_OF_ROOM.has(err.details.reason)) throw err;
            log(`${label}: time is nearly up, asking session ${id} for what it has`);
            if (!ids.includes(id)) ids.push(id);
            cutShort = true;
            result = await ask('Your time is up. Hand in your answer now, from what you have already worked out in this session. Do not look up anything else and do not go over it again. Leave out what you are not sure of, and say what you did not get to.',
                wrapUp, { label: `${label} (wrap-up)`, resume: id });
            if (ids.some((x) => x !== id)) throw new SessionError(`${label}: the wrap-up went to another session`);
        }
        if (!ids.length) ledger.add(undefined, label);
        for (const id of ids) ledger.add(id, label);
        const session = readSession(projectsDir, ids[0]);
        assertNewSession(session, begunAt, label);
        const minutes = Number(((now() - begunAt) / 60000).toFixed(1));
        sessions.push({ label, id: ids[0], model: session.model, minutes, cutShort, tools: toolSummary(session) });
        log(`${label}: done in ${minutes} min${cutShort ? ' (cut short)' : ''}, tools ${JSON.stringify(toolSummary(session))}`);
        return { result, session, cutShort };
    }
    return { step, sessions, limitSeconds: limitMinutes * 60 };
}

/** Has the member really use every tool a review needs. Returns the tools that do not work; [] when all do. */
export async function checkTools({ steps, commit, folder, probe }) {
    const { session } = await steps.step('pr-reviewer', 'tool check', `This is a test of your tools, not a review. Make each of these calls exactly once, one at a time, whatever the answers are. When one fails, go on with the next.

1. Read: file_path ${folder}/${probe.file}, limit 5
2. Grep: pattern ${probe.symbol}, path ${folder}/${path.posix.dirname(probe.file)}, output_mode content, head_limit 3
3. Glob: pattern ${path.posix.basename(probe.file)}, path ${folder}/${path.posix.dirname(probe.file)}
4. kb_session_prime: hint_symbols ["${probe.symbol}"], hint_modules ["${probe.file}"]
5. kb_query: query "${probe.knowledge}", confidence ["CONFIRMED","INFERRED"], limit 2
6. code_query: query "${probe.query}"
7. code_context: name "${probe.symbol}", file_path "${probe.file}"
8. code_impact: target "${probe.symbol}", direction "upstream", file_path "${probe.file}"
9. code_graph: symbol "${probe.symbol}"
10. code_tests: symbol "${probe.symbol}"
11. code_map: top 3

Then answer with the one word: done`);
    // Judged by what the tools answered, not by what the model says about them.
    return toolProblems(session, commit);
}

/** What happens when it is merged. Losing this step costs the step, not the review. */
async function checkMerge({ steps, base, layout, review, log }) {
    if (!layout.merge) return { merge: null, found: [] };
    const { behind, conflicts, ...folders } = layout.merge;
    try {
        const { result, cutShort } = await steps.step('pr-merge-checker', 'when merged', `Check what happens when this pull request is merged.\n\n${show({
            ...base, ...folders, conflicts: conflicts.join('\n') || 'none', alreadyFound: review.findings.map(({ file, line, title }) => ({ file, line, title })),
        })}`, { schema: schemaOf('pr-merge-checker'), keepFree: steps.limitSeconds * CHECK_SHARE, wrapUp: WRAP_UP_S.merge });
        if (cutShort) review.limits.push('The time ran out before everything about merging was looked at.');
        review.limits.push(...result.limits);
        return { merge: { behind, conflicts, outcome: result.outcome, summary: result.summary, resolutions: result.conflicts }, found: result.findings.map((f) => ({ ...f, whenMerged: true })) };
    } catch (err) {
        if (err instanceof SessionError) throw err;
        log(`when merged failed: ${err.message}`);
        review.limits.push('Whether it still works with the newest target branch was not looked at.');
        return { merge: { behind, conflicts }, found: [] };
    }
}

/** @returns {Promise<{ review: object, merge: object|null, dropped: object[], secondCheck: 'done'|'not-needed'|'failed' }>} */
export async function reviewPullRequest({ steps, request, layout, log = () => {} }) {
    const base = {
        pr: { title: request.title, description: request.body || '(no description)', author: request.author, commits: request.commits ?? [] },
        diff: layout.diff, code: layout.code, projectDocs: layout.projectDocs,
    };
    const { result: review, cutShort } = await steps.step('pr-reviewer', 'review', `Review this pull request.\n\n${show({
        ...base, history: layout.history, ...(layout.discussion ? { discussion: layout.discussion } : {}), outsideContributor: String(!!request.outsideContributor), ciStatus: request.ciStatus || 'unknown',
        'changed files': layout.files.join('\n'), ...(request.earlierFindings?.length ? { earlierFindings: request.earlierFindings } : {}),
    })}`, { schema: schemaOf('pr-reviewer'), keepFree: steps.limitSeconds * (CHECK_SHARE + (layout.merge ? MERGE_SHARE : 0)), wrapUp: WRAP_UP_S.review });
    if (cutShort) review.limits.push('The time for this review ran out before everything was looked at.');
    review.limits.push(...layout.notReviewed.map((f) => `Generated or recorded data, not reviewed: ${f}`));
    const { merge, found } = await checkMerge({ steps, base, layout, review, log });
    const all = [...review.findings, ...found].sort((a, b) => a.severity.localeCompare(b.severity));
    if (!all.length) return { review, merge, dropped: [], secondCheck: 'not-needed' };

    const numbered = all.map((f, i) => ({ number: i + 1, ...f }));
    let verdicts;
    try {
        ({ result: { verdicts } } = await steps.step('pr-checker', 'second check', `Check these findings before they are posted.\n\n${show({ ...base, ...(layout.merge ? { merged: layout.merge.merged, targetChanges: layout.merge.targetChanges } : {}), findings: numbered })}`, { schema: schemaOf('pr-checker'), wrapUp: WRAP_UP_S.check }));
    } catch (err) {
        if (err instanceof SessionError) throw err;
        log(`second check failed: ${err.message}`);
        return { review: { ...review, findings: [] }, merge, dropped: numbered, secondCheck: 'failed' };
    }
    const byNumber = new Map(verdicts.map((v) => [v.number, v]));
    const kept = [];
    const dropped = [];
    for (const { number, ...finding } of numbered) {
        const v = byNumber.get(number);
        if (!v || v.verdict === 'refuted') { dropped.push({ ...finding, verdict: v ?? null }); continue; }
        kept.push({ ...finding, problem: v.correctedProblem ?? finding.problem, suggestion: v.correctedSuggestion ?? finding.suggestion, confidence: v.verdict === 'confirmed' ? finding.confidence : 'low', causedByPr: v.causedByPr });
    }
    const unchecked = dropped.filter((d) => !d.verdict).length;
    if (unchecked) review.limits.push(`${unchecked} possible finding${unchecked === 1 ? ' is' : 's are'} not shown, because the time ran out before ${unchecked === 1 ? 'it was' : 'they were'} checked a second time.`);
    return { review: { ...review, findings: kept }, merge, dropped, secondCheck: 'done' };
}
