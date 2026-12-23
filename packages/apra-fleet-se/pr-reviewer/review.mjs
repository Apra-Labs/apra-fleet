// The steps of a review. Each step is one agent() call and one new session on the member.
// The member decides which model answers; nothing here depends on it.
import fs from 'node:fs';
import path from 'node:path';
import { resolveSchemasDir } from './schemas-dir.mjs';
import { assertNewSession, readSession, toolProblems, toolSummary } from './sessions.mjs';

const MAX_TURNS = 300;
const SILENCE_S = 1200;
const CHECK_SHARE = 0.3; // of the time limit, kept free for checking the findings

const schemaOf = (role) => JSON.parse(fs.readFileSync(path.join(resolveSchemasDir(), `${role}-output.json`), 'utf8'));
const show = (data) => Object.entries(data).map(([k, v]) => `${k}:\n${typeof v === 'string' ? v : JSON.stringify(v, null, 1)}`).join('\n\n');

export function createSteps({ agent, member, ledger, projectsDir, limitMinutes, log = () => {}, now = Date.now, tier = 'premium' }) {
    const start = now();
    const sessions = [];
    const secondsLeft = () => Math.floor(limitMinutes * 60 - (now() - start) / 1000);

    async function step(role, label, prompt, { schema, keepFree = 0 } = {}) {
        const left = secondsLeft() - keepFree;
        if (left < 60) throw new Error(`the review did not finish within ${limitMinutes} minutes`);
        const begunAt = now();
        const ids = [];
        log(`${label}: started`);
        const result = await agent(prompt, {
            member_name: member, agentType: role, label, model: tier, schema,
            resume: false, // always a new session; only the engine's own repair of an answer continues it
            max_turns: MAX_TURNS, timeout_s: Math.min(SILENCE_S, left), max_total_s: left,
            onSessionId: (id) => { if (!ids.includes(id)) ids.push(id); },
        });
        if (!ids.length) ledger.add(undefined, label);
        for (const id of ids) ledger.add(id, label);
        const session = readSession(projectsDir, ids[0]);
        assertNewSession(session, begunAt, label);
        const minutes = Number(((now() - begunAt) / 60000).toFixed(1));
        sessions.push({ label, id: ids[0], minutes, tools: toolSummary(session) });
        log(`${label}: done in ${minutes} min, tools ${JSON.stringify(toolSummary(session))}`);
        return { result, session };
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

/** @returns {Promise<{ review: object, dropped: object[], secondCheck: 'done'|'not-needed'|'failed' }>} */
export async function reviewPullRequest({ steps, request, layout, log = () => {} }) {
    const base = {
        pr: { title: request.title, description: request.body || '(no description)', author: request.author, commits: request.commits ?? [] },
        diff: layout.diff, code: layout.code, projectDocs: layout.projectDocs,
    };
    const { result: review } = await steps.step('pr-reviewer', 'review', `Review this pull request.\n\n${show({
        ...base, history: layout.history, outsideContributor: String(!!request.outsideContributor), ciStatus: request.ciStatus || 'unknown',
        'changed files': layout.files.join('\n'), ...(request.earlierFindings?.length ? { earlierFindings: request.earlierFindings } : {}),
    })}`, { schema: schemaOf('pr-reviewer'), keepFree: steps.limitSeconds * CHECK_SHARE });
    review.limits.push(...layout.notReviewed.map((f) => `Generated or recorded data, not reviewed: ${f}`));
    if (!review.findings.length) return { review, dropped: [], secondCheck: 'not-needed' };

    const numbered = review.findings.map((f, i) => ({ number: i + 1, ...f }));
    let verdicts;
    try {
        ({ result: { verdicts } } = await steps.step('pr-checker', 'second check', `Check these findings before they are posted.\n\n${show({ ...base, findings: numbered })}`, { schema: schemaOf('pr-checker') }));
    } catch (err) {
        if (err.name === 'SessionError' || err.constructor?.name === 'SessionError') throw err;
        log(`second check failed: ${err.message}`);
        return { review: { ...review, findings: [] }, dropped: numbered, secondCheck: 'failed' };
    }
    const byNumber = new Map(verdicts.map((v) => [v.number, v]));
    const kept = [];
    const dropped = [];
    for (const { number, ...finding } of numbered) {
        const v = byNumber.get(number);
        if (!v || v.verdict === 'refuted') { dropped.push({ ...finding, verdict: v ?? null }); continue; }
        kept.push({ ...finding, problem: v.correctedProblem ?? finding.problem, confidence: v.verdict === 'confirmed' ? finding.confidence : 'low', causedByPr: v.causedByPr });
    }
    return { review: { ...review, findings: kept }, dropped, secondCheck: 'done' };
}
