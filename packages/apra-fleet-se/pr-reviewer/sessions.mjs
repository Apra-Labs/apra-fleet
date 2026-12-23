// Proof, from the member's own records, of what a session did: that it was new, and that its tools
// really answered.
import fs from 'node:fs';
import path from 'node:path';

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

function findTranscript(projectsDir, id) {
    for (const dir of fs.readdirSync(projectsDir)) {
        const file = path.join(projectsDir, dir, `${id}.jsonl`);
        if (fs.existsSync(file)) return file;
    }
    throw new SessionError(`no record found of session ${id}`);
}

/** @returns {{ startedAt: number, model: string|null, calls: { tool: string, input: object, ok: boolean, text: string }[] }} */
export function readSession(projectsDir, id) {
    const calls = new Map();
    let startedAt = Infinity;
    let model = null;
    for (const line of fs.readFileSync(findTranscript(projectsDir, id), 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (o.timestamp) startedAt = Math.min(startedAt, Date.parse(o.timestamp));
        // Other records may repeat a call after its answer; only the conversation itself counts.
        if (o.type !== 'assistant' && o.type !== 'user') continue;
        if (o.type === 'assistant' && /^[\w.:/-]{1,60}$/.test(o.message?.model ?? '')) model = o.message.model;
        const content = Array.isArray(o.message?.content) ? o.message.content : [];
        for (const b of content) {
            if (b.type === 'tool_use' && !calls.has(b.id)) calls.set(b.id, { tool: b.name.replace(/^mcp__apra-fleet__/, ''), input: b.input, ok: false, text: '(no answer)' });
            if (b.type === 'tool_result' && calls.has(b.tool_use_id)) {
                const text = typeof b.content === 'string' ? b.content : (b.content ?? []).map((x) => x.text ?? '').join('');
                Object.assign(calls.get(b.tool_use_id), { ok: !b.is_error, text });
            }
        }
    }
    return { startedAt, model, calls: [...calls.values()] };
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
    Read: (t) => (t.trim() ? null : 'the answer is empty'),
    Grep: (t) => (t.trim() && !/^No (files|matches) found/.test(t) ? null : 'the answer is empty'),
    Glob: (t) => (t.trim() && !/^No files found/.test(t) ? null : 'the answer is empty'),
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

const FORBIDDEN = /^(Bash|PowerShell|Edit|Write|NotebookEdit|Agent|Task|WebFetch|WebSearch|execute_command|execute_prompt|send_\w+|receive_files|kb_(capture|promote|demote|invalidate|import|harvest|setup)|code_reindex)$/;
/** Tools that ran although a reviewer must not have them. Permissions refuse them; this notices when they do not. */
export function forbiddenCalls(session) {
    return [...new Set(session.calls.filter((c) => c.ok && FORBIDDEN.test(c.tool)).map((c) => c.tool))];
}

/** @returns {string[]} one line for each tool that did not prove that it works */
export function toolProblems(session, commit) {
    return REQUIRED_TOOLS.flatMap((tool) => {
        const calls = session.calls.filter((c) => c.tool === tool);
        if (!calls.length) return [`${tool}: was not called or is not available`];
        const reasons = calls.map((c) => (c.ok ? USEFUL[tool](c.text, commit) : `failed: ${c.text.slice(0, 200)}`));
        return reasons.includes(null) ? [] : [`${tool}: ${reasons[0]}`];
    });
}

export function toolSummary(session) {
    const out = {};
    for (const c of session.calls) {
        out[c.tool] ??= { ok: 0, failed: 0 };
        out[c.tool][c.ok ? 'ok' : 'failed'] += 1;
    }
    return out;
}
