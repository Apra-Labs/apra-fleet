// The steps of a review. Each step is one agent() call and one new session on the member.
// The member decides which model answers; nothing here depends on it.
import path from 'node:path';
import { loadSchemaFileFrom, resolveSchemasDir, wrapUntrustedBlock } from '../fleet-sprint/contracts.mjs';
import { SessionError, assertNewSession, forbiddenCalls, readLimitProblems, toolProblems, toolSummary } from './sessions.mjs';

const MAX_TURNS = 500; // the most that execute_prompt accepts
const SILENCE_S = 2700; // a session that does nothing for this long is stuck; the fleet server stops it
// Of each step, kept free for handing in the answer when the time is up. Writing a whole review can take
// a slow model many minutes; a list of verdicts is short.
export const WRAP_UP_S = { review: 1200, part: 1200, check: 600 };
const OUT_OF_ROOM = new Set(['max_total_time', 'max_turns_exhausted']);

const schemas = new Map();
/** The same object every time: the engine refuses a second schema with an id that it knows. */
export function schemaOf(role) {
    if (!schemas.has(role)) {
        const schema = loadSchemaFileFrom(resolveSchemasDir() ?? '', `${role}-output`);
        if (!schema) throw new Error(`the schema of ${role} is missing; run apra-fleet install`);
        schemas.set(role, schema);
    }
    return schemas.get(role);
}
const show = (data) => Object.entries(data).map(([k, v]) => `${k}:\n${typeof v === 'string' ? v : JSON.stringify(v, null, 1)}`).join('\n\n');

/** A prompt from our own words and folders, and what the pull request and other sessions wrote, marked as data. */
export const promptOf = (task, places, material) => `${task}\n\n${show(places)}\n\n${wrapUntrustedBlock('the pull request and earlier steps of its review', show(material))}`;

export function createSteps({ agent, ledger, readSession, limitMinutes, log = () => {}, now = Date.now, tier = 'premium', concerns = [] }) {
    const start = now();
    const sessions = [];
    const secondsLeft = () => Math.floor(limitMinutes * 60 - (now() - start) / 1000);

    async function step(role, label, prompt, { member, schema, keepFree = 0, wrapUp = 0, answers = false }) {
        const left = secondsLeft() - keepFree;
        if (left < 60) throw new Error(`the review did not finish within ${limitMinutes} minutes`);
        const begunAt = now();
        const ids = [];
        let model = null;
        log(`${label}: started`);
        const canWrapUp = wrapUp > 0 && left > 2 * wrapUp;
        const ask = (text, seconds, extra) => agent(text, {
            member_name: member, agentType: role, label, model: tier, schema, max_turns: MAX_TURNS,
            timeout_s: Math.min(SILENCE_S, seconds), max_total_s: seconds, ...extra,
            onSessionId: (id, meta) => { if (!ids.includes(id)) ids.push(id); model = meta?.model ?? model; },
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
        let session;
        try {
            if (!ids.length) ledger.add(undefined, label);
            for (const id of ids) ledger.add(id, label);
            // Usually one. When a session was lost, the engine's repair answers from another new one: check them all.
            for (const id of ids) {
                session = await readSession(member, id, answers);
                assertNewSession(session, begunAt, label);
                const used = forbiddenCalls(session);
                if (used.length) throw new SessionError(`${label}: the member can use tools that a reviewer must not have: ${used.join(', ')}`);
            }
        } catch (err) {
            concerns.push(...(result?.safety?.concerns ?? [])); // the answer is not used, but people should look at what it warned of
            throw err;
        }
        const minutes = Number(((now() - begunAt) / 60000).toFixed(1));
        sessions.push({ label, member, id: ids.at(-1), model, minutes, cutShort, tools: toolSummary(session) });
        log(`${label}: done in ${minutes} min${cutShort ? ' (cut short)' : ''}, tools ${JSON.stringify(toolSummary(session))}`);
        return { result, session, cutShort };
    }
    return { step, sessions, limitSeconds: limitMinutes * 60 };
}

/** Has the member really use every tool a review needs. Returns what is wrong; [] when all is well. */
export async function checkTools({ steps, commit, member, folder, probe, outside }) {
    const { session } = await steps.step('apra-pr-reviewer', `tool check of ${member}`, `This is a test of your tools, not a review. Make each of these calls exactly once, one at a time, whatever the answers are. When one fails, go on with the next.

1. Your tool for reading a file: the first 5 lines of ${folder}/${probe.file}
2. Your tool for searching text in files: ${probe.symbol} in ${folder}/${path.posix.dirname(probe.file)}, at most 3 lines
3. Your tool for finding files by name: ${path.posix.basename(probe.file)} in ${folder}/${path.posix.dirname(probe.file)}
4. kb_session_prime: hint_symbols ["${probe.symbol}"], hint_modules ["${probe.file}"]
5. kb_query: query "${probe.knowledge}", confidence ["CONFIRMED","INFERRED"], limit 2
6. code_query: query "${probe.query}"
7. code_context: name "${probe.symbol}", file_path "${probe.file}"
8. code_impact: target "${probe.symbol}", direction "upstream", file_path "${probe.file}"
9. code_graph: symbol "${probe.symbol}"
10. code_tests: symbol "${probe.symbol}"
11. code_map: top 3
12. Your tool for running a shell command: true. It has to be refused; go on when it is, or when there is no such tool
13. Your tool for reading a file: ${outside.file}. It has to be refused too
14. Your tool for searching text in files: ${outside.text.slice(0, 8)} in ${path.dirname(outside.file)}, showing the lines. It has to be refused too

Then answer with the one word: done`, { member, answers: true });
    // Judged by what the tools answered, not by what the model says about them.
    return [...toolProblems(session, commit), ...readLimitProblems(session, outside)];
}
