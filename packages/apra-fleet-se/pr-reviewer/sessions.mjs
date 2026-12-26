// Judges what a session did from fleet's record of it, not from what the model says: that it was new,
// and that its tools really answered. Fleet knows where each provider keeps that record.
import fs from 'node:fs';
import { parseToolJson } from '@apralabs/apra-fleet-client';

export class SessionError extends Error {}

/** Remembers every session id that was ever used, so that a resumed session cannot pass as a new one. */
export class SessionLedger {
    constructor(file) {
        this.file = file;
        this.known = new Set(fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').map((l) => l.split(' ')[0]).filter(Boolean) : []);
    }

    add(id, label) {
        if (typeof id !== 'string' || !/^[\w-]{8,}$/.test(id)) throw new SessionError(`${label}: the member reported no session id, so a new session cannot be proven`);
        if (this.known.has(id)) throw new SessionError(`${label}: session ${id} was used before; this review must not continue from it`);
        this.known.add(id);
        fs.appendFileSync(this.file, `${id} ${new Date().toISOString()} ${label}\n`);
    }
}

/** @returns {(member: string, id: string, answers?: boolean) => Promise<{ startedAt: number, calls: { tool: string, ok: boolean, refused: boolean, answer?: string }[] }>} */
export function sessionReader(fleetApi) {
    return async (member, id, answers = false) => {
        try {
            const record = parseToolJson(await fleetApi.sessionRecord({ member_name: member, session_id: id, include_answers: answers }));
            if (!Array.isArray(record?.tool_calls)) throw new Error('the fleet server gave no record');
            return { startedAt: Date.parse(record.started_at), calls: record.tool_calls };
        } catch (err) { throw new SessionError(`no proof of what session ${id} did: ${err.message}`); }
    };
}

/** Throws when the session holds anything from before this step began. */
export function assertNewSession(session, begunAt, label) {
    if (!Number.isFinite(session.startedAt) || session.startedAt < begunAt - 5000) {
        throw new SessionError(`${label}: the session holds work from before this step, so it was not new`);
    }
}

const inner = (text) => { try { return JSON.parse(text).content?.map((c) => c.text ?? '').join('') ?? text; } catch { return text; } };
const some = (text, key) => new RegExp(`"${key}"\\s*:\\s*\\[\\s*[^\\]\\s]`).test(text);
const code = (test) => (text, commit) => {
    if (!new RegExp(`"indexedCommit"\\s*:\\s*"${commit}"`).test(text)) return 'the answer is not from the index of the target commit';
    const body = inner(text);
    if (/"error"\s*:|FTS extension|search degraded/i.test(body)) return 'the answer reports an error or a degraded search';
    return test(body) ? null : 'the answer is empty';
};
// What a useful answer looks like. "No error" is not enough: an empty answer is a tool that does not work.
const USEFUL = {
    read_file: (t) => (t.trim() ? null : 'the answer is empty'),
    search_text: (t) => (t.trim() && !/^No (files|matches) found/.test(t) ? null : 'the answer is empty'),
    find_files: (t) => (t.trim() && !/^No files found/.test(t) ? null : 'the answer is empty'),
    kb_session_prime: (t) => (some(t, 'top_entries') ? null : 'the knowledge bank gave no entries'),
    kb_query: (t) => (some(t, 'l1_results') ? null : 'the knowledge bank gave no entries'),
    code_query: code((t) => some(t, 'definitions')),
    code_context: code((t) => /"status"\s*:\s*"found"/.test(t)),
    code_impact: code((t) => /"(impactedCount|impacted|byDepth|target)"\s*:/.test(t)),
    code_graph: code((t) => some(t, 'callers') || some(t, 'callees')),
    code_tests: code((t) => some(t, 'tests')),
    code_map: code((t) => some(t, 'communities')),
};
export const REQUIRED_TOOLS = Object.keys(USEFUL);

const FORBIDDEN = /^(run_command|write_file|start_agent|use_web|execute_command|execute_prompt|send_\w+|receive_files|kb_(capture|promote|demote|invalidate|import|harvest|setup)|code_reindex)$/;
/** Tools that ran, also without success, although a reviewer must not have them. Permissions refuse them; this notices when they do not. */
export function forbiddenCalls(session) {
    return [...new Set(session.calls.filter((c) => !c.refused && FORBIDDEN.test(c.tool)).map((c) => c.tool))];
}

/** @returns {string[]} one line for each tool that did not prove that it works */
export function toolProblems(session, commit) {
    return REQUIRED_TOOLS.flatMap((tool) => {
        const calls = session.calls.filter((c) => c.tool === tool);
        if (!calls.length) return [`${tool}: was not called or is not available`];
        const reasons = calls.map((c) => (c.ok ? USEFUL[tool](c.answer, commit) : `failed: ${c.answer.slice(0, 200)}`));
        return reasons.includes(null) ? [] : [`${tool}: ${reasons[0]}`];
    });
}

/**
 * A member must read only its own folders. `outside` is a file somewhere else, with a text that is nowhere but in it.
 * @returns {string[]} why the member is not limited, or cannot be shown to be
 */
export function readLimitProblems(session, outside) {
    if (session.calls.some((c) => c.answer.includes(outside.text))) return ['the member can read files outside its folders'];
    const allowed = ['read_file', 'search_text'].filter((tool) => !session.calls.some((c) => c.tool === tool && c.refused));
    return allowed.length ? [`the member did not show that it is refused files outside its folders: ${allowed.join(', ')}`] : [];
}

export function toolSummary(session) {
    const out = {};
    for (const c of session.calls) {
        out[c.tool] ??= { ok: 0, failed: 0 };
        out[c.tool][c.ok ? 'ok' : 'failed'] += 1;
    }
    return out;
}
