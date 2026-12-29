// Sprint texts, the recording side: the complete text of every prompt a
// sprint sends, its raw reply, and the sprint's log lines, written to local
// files that the fleet server of this computer uploads to the cloud.
//
//   <fleet data dir>/cloud-sprint-texts.on              the switch
//   <fleet data dir>/cloud-sprint-texts/<run>/seq       the last number given
//   <fleet data dir>/cloud-sprint-texts/<run>/<n>.jsonl one file per prompt
//   <fleet data dir>/cloud-sprint-texts/<run>/log.jsonl the log lines
//
// Only the fleet server writes the switch: while the computer is joined to a
// cloud workspace, its cloud device sync is on and the workspace keeps sprint
// texts. Without the switch nothing is recorded, no number is given and no
// file or folder is made. The switch is looked at for every prompt and log
// line (one cached stat a second).
//
// Files are only ever appended to, one JSON object per line, so no file is
// replaced while the fleet server reads it. A prompt file has a `sent` line
// (before the prompt goes to the member) and a `reply` line (when it ended,
// also on a failure, stop or timeout). The fleet server deletes a prompt file
// once its ended version is uploaded, never `seq`, so a number is never given
// twice in a run.
//
// The texts are taken before secrets are filled in (the engine's prompt holds
// placeholders); the fleet server cleans every text before the upload. The
// names are a contract with the fleet server (src/services/sprint-texts-files.ts
// and cloud-sprint-texts.ts); a test checks both sides agree.

import fs from 'node:fs';
import path from 'node:path';

export const SPRINT_TEXTS_SWITCH_FILE = 'cloud-sprint-texts.on';
export const SPRINT_TEXTS_DIR = 'cloud-sprint-texts';
export const SPRINT_TEXTS_SEQ_FILE = 'seq';
export const SPRINT_TEXTS_LOG_FILE = 'log.jsonl';
/** The highest number a prompt of one sprint can have. */
export const MAX_PROMPT_NUMBER = 100000;
const SWITCH_CACHE_MS = 1000;

/** One flat folder name for a run id (the same rule as the fleet server's). */
export function sprintTextsRunDirName(runId) {
    const s = String(runId).replace(/[^A-Za-z0-9._-]/g, '_');
    return /^\.*$/.test(s) ? `_${s}` : s;
}

export function sprintTextsPaths(dataDir, runId) {
    const root = path.join(dataDir, SPRINT_TEXTS_DIR);
    const runDir = path.join(root, sprintTextsRunDirName(runId));
    return { switchFile: path.join(dataDir, SPRINT_TEXTS_SWITCH_FILE), root, runDir };
}

/**
 * @param {{ dataDir: string, runId: string, fs?: typeof fs, now?: () => number, warn?: (line: string) => void }} deps
 */
export function createPromptTextRecorder(deps) {
    const fsx = deps.fs ?? fs;
    const now = deps.now ?? Date.now;
    const p = sprintTextsPaths(deps.dataDir, deps.runId);
    let switchSeen = { at: -Infinity, on: false };
    /** The last number given, once read from `seq`. */
    let last = null;
    let warned = false;
    /** Says once that texts are missing, and why; the sprint goes on. */
    const failed = (err) => {
        if (warned) return;
        warned = true;
        const why = err?.code ?? err?.message ?? 'error';
        try { (deps.warn ?? console.warn)(`sprint texts: a prompt, reply or log line could not be recorded (${why}); the sprint goes on, but its texts in the cloud are not complete`); } catch { /* no output */ }
    };

    const switchOn = () => {
        const t = now();
        if (t - switchSeen.at >= SWITCH_CACHE_MS) {
            let on = false;
            try { on = fsx.existsSync(p.switchFile); } catch { on = false; }
            switchSeen = { at: t, on };
        }
        return switchSeen.on;
    };
    const runDir = () => {
        fsx.mkdirSync(p.runDir, { recursive: true, mode: 0o700 });
        return p.runDir;
    };
    const append = (file, obj) => {
        fsx.appendFileSync(path.join(runDir(), file), `${JSON.stringify(obj)}\n`, { encoding: 'utf-8', mode: 0o600 });
    };
    const lastNumber = () => {
        if (last !== null) return last;
        let n = 0;
        try {
            const v = Number.parseInt(fsx.readFileSync(path.join(p.runDir, SPRINT_TEXTS_SEQ_FILE), 'utf-8').trim(), 10);
            // Damaged: which numbers were given is not known, and none may be given twice.
            if (!Number.isInteger(v) || v <= 0) return null;
            n = v;
        } catch (err) {
            if (err?.code !== 'ENOENT') return null;
        }
        return n;
    };
    const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);

    return {
        switchOn,
        /** @returns {number|null} the prompt's number, or null when nothing is recorded */
        sent(info) {
            if (!switchOn()) return null;
            try {
                const before = lastNumber();
                if (before === null) { failed({ code: `the counter in ${path.join(p.runDir, SPRINT_TEXTS_SEQ_FILE)} is damaged or cannot be read` }); return null; }
                const n = before + 1;
                if (n > MAX_PROMPT_NUMBER) return null;
                // The number is stored before it is used: never given twice, also after a crash.
                // Renamed into place, so a crash never leaves half a number.
                const seq = path.join(runDir(), SPRINT_TEXTS_SEQ_FILE);
                try {
                    fsx.writeFileSync(`${seq}.tmp`, String(n), { mode: 0o600 });
                    fsx.renameSync(`${seq}.tmp`, seq);
                } catch (err) {
                    // A leftover would count as a text that waits.
                    fsx.rmSync(`${seq}.tmp`, { force: true });
                    throw err;
                }
                last = n;
                append(`${n}.jsonl`, {
                    kind: 'sent', n,
                    activityId: info.activityId ?? null,
                    phase: info.phase ?? null,
                    label: info.label ?? null,
                    member: info.member ?? null,
                    model: info.model ?? null,
                    role: info.role ?? null,
                    resumed: info.resumed === true,
                    startedAt: iso(info.startedAt ?? now()),
                    task: typeof info.prompt === 'string' ? info.prompt : null,
                });
                return n;
            } catch (err) {
                failed(err);
                return null;
            }
        },
        reply(n, info) {
            const file = path.join(p.runDir, `${n}.jsonl`);
            try {
                // Turned off meanwhile: the fleet server deletes what waits, and nothing new is written.
                if (!switchOn()) { fsx.rmSync(file, { force: true }); return; }
                // Sent while off, or already taken or dropped by the fleet server: a reply alone is no prompt.
                if (!fsx.existsSync(file)) return;
                const reply = typeof info.reply === 'string' && info.reply.trim() !== '' ? info.reply : null;
                append(`${n}.jsonl`, {
                    kind: 'reply', n,
                    endedAt: iso(info.endedAt ?? now()),
                    state: reply !== null ? 'answered' : 'no_reply',
                    reply,
                    problem: info.problem ? String(info.problem) : (reply === null ? (info.cancelled ? 'stopped' : 'no reply') : null),
                    usage: info.usage && typeof info.usage === 'object' ? info.usage : null,
                    cost: typeof info.cost === 'number' && Number.isFinite(info.cost) ? info.cost : null,
                    model: typeof info.model === 'string' ? info.model : null,
                });
            } catch (err) { failed(err); }
        },
        log(msg, time) {
            if (typeof msg !== 'string' || !switchOn()) return;
            try { append(SPRINT_TEXTS_LOG_FILE, { at: iso(time ?? now()), msg }); } catch (err) { failed(err); }
        },
    };
}

/**
 * Wires the recorder into a FleetWorkflow: its prompts and its log events.
 * @param {{ recordPromptTexts(r: object): void, on(ev: string, fn: Function): void }} workflow
 */
export function attachPromptTexts(workflow, deps) {
    const recorder = createPromptTextRecorder(deps);
    workflow.recordPromptTexts(recorder);
    workflow.on('log', (entry) => recorder.log(entry && entry.msg, entry && entry.time));
    return recorder;
}
