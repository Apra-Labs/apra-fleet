// =============================================================================
// deploy.md Teardown: the engine runs it, never an AI role.
//
// CONTRACT (docs/fleet-sprint-getting-started.md section 2.2): deploy.md may
// carry an optional `## Teardown` section made of
//   1. one or more fenced code blocks of commands, one command per line. A
//      block tagged sh/bash/shell/zsh runs only in a POSIX shell, one tagged
//      powershell/pwsh/ps1/ps only in a PowerShell shell, an untagged block in
//      any shell; any other tag is never run.
//   2. a `Check:` line (or `Check (sh):` / `Check (powershell):`), outside the
//      blocks: a command in backticks, optionally followed by the text its
//      output must contain in backticks, e.g.
//          Check: `node scripts/server.mjs status` prints `stopped`
// Success = every selected command exits 0 and the check command exits 0 and,
// when an expected text is given, its stdout contains that text.
//
// WHY THE ENGINE RUNS IT. AI roles are forbidden to stop processes (the kill
// rules every member config carries, and the "never terminate a process this
// run did not start" rule in every role prompt), and an AI opinion is no
// success test. The engine runs the literal commands through execute_command
// on the deployer's member, in its work folder, with a time limit, and judges
// the result from the Check line alone. The text never comes from the sprint
// branch: it is deploy.md at the base commit as read at sprint start, so a
// doer cannot make the engine run a command outside the permission rules.
//
// WHICH SHELL. Chosen by the member's registered SHELL, not its OS: a Windows
// member whose shell is Git Bash ('gitbash') is POSIX; a Windows member with
// any other (or no) recorded shell is PowerShell, the same rule
// se-os-commands.mjs getSeCommands() applies. A member whose OS could not be
// resolved gets only the untagged blocks -- never a guess.
//
// THE INSTANCE RECORD. Before every deploy dispatch the engine writes a small
// per-member record (sprint id, pid, base commit, the Teardown text) under
// the fleet data directory; a verified teardown removes it. A record that is
// still there means an instance may be up: the next deploy on that member, in
// this sprint or the next one (after a crash, kill or reboot), runs the
// teardown first, with the record's own text.
//
// This module holds no command() call of its own: every member command goes
// through the injected `exec` (see makeCommandExec / makeDirectExec).
// =============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ApraFleet, commandFailureOf } from '@apralabs/apra-fleet-client';
import { getFleetDataDir } from '@apralabs/apra-fleet-client/server-resolution';
import { redactCommandSecrets } from './vcs-providers/index.mjs';

/** The deploy.md heading this module reads. */
export const TEARDOWN_HEADING = 'Teardown';

/** Result when the section has no runnable commands or no Check line. */
export const TEARDOWN_NOT_RUNNABLE = 'teardown is not runnable: write commands and a Check line';

/** The sprint-start warning for a deploy.md with no Teardown section. */
export const TEARDOWN_MISSING_WARNING =
    'deploy.md has no Teardown section; instances started by deploys are left running. ' +
    'Add a Teardown section (commands plus a Check line) so the engine stops them after each integration test.';

/** Hard wall-clock limit of one teardown command (execute_command max_total_s). */
export const TEARDOWN_COMMAND_MAX_S = 120;
/** Inactivity limit of one teardown command (execute_command timeout_s). */
export const TEARDOWN_COMMAND_IDLE_S = 60;

/** Max characters of one command output kept in logs and the run state. */
const OUTPUT_MAX = 600;

const POSIX_TAGS = new Set(['sh', 'bash', 'shell', 'zsh']);
const POWERSHELL_TAGS = new Set(['powershell', 'pwsh', 'ps1', 'ps']);

function shellOfTag(tag) {
    const t = String(tag || '').trim().toLowerCase();
    if (!t) return 'any';
    if (POSIX_TAGS.has(t)) return 'posix';
    if (POWERSHELL_TAGS.has(t)) return 'powershell';
    return 'other';
}

/**
 * The body of deploy.md's Teardown section (text after the heading line up to
 * the next level-2 heading), or null when the section is absent.
 * @param {string} deployMd
 * @returns {string|null}
 */
export function extractTeardownSection(deployMd) {
    const lines = String(deployMd ?? '').replace(/\r\n?/g, '\n').split('\n');
    let start = -1;
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
        if (/^\s*```/.test(lines[i])) inFence = !inFence;
        if (!inFence && /^##\s+Teardown\s*$/i.test(lines[i])) { start = i + 1; break; }
    }
    if (start < 0) return null;
    const out = [];
    inFence = false;
    for (let i = start; i < lines.length; i++) {
        if (/^\s*```/.test(lines[i])) inFence = !inFence;
        if (!inFence && /^##\s/.test(lines[i])) break;
        out.push(lines[i]);
    }
    return out.join('\n');
}

/**
 * Parses a Teardown section body.
 * @param {string|null} section extractTeardownSection()'s result
 * @returns {{ present: boolean, blocks: Array<{ shell: string, tag: string, commands: string[] }>,
 *   checks: Array<{ shell: string, command: string, expect: string|null }> }}
 */
export function parseTeardownSection(section) {
    if (section == null) return { present: false, blocks: [], checks: [] };
    const blocks = [];
    const checks = [];
    let fence = null;
    for (const raw of String(section).split('\n')) {
        const open = raw.match(/^\s*```\s*([A-Za-z0-9_+-]*)\s*$/);
        if (fence) {
            if (/^\s*```\s*$/.test(raw)) { blocks.push(fence); fence = null; continue; }
            const line = raw.trim();
            if (line && !line.startsWith('#')) fence.commands.push(line);
            continue;
        }
        if (open) { fence = { shell: shellOfTag(open[1]), tag: open[1] || '', commands: [] }; continue; }
        const check = parseCheckLine(raw);
        if (check) checks.push(check);
    }
    // An unclosed fence is not a block: nothing in it is run.
    return { present: true, blocks, checks };
}

/**
 * One `Check:` line, or null. `Check (sh): ...` / `Check (powershell): ...`
 * applies to that shell only.
 * @param {string} raw
 */
export function parseCheckLine(raw) {
    const m = String(raw).match(/^\s*(?:[-*]\s+)?\**Check(?:\s*\(\s*([A-Za-z0-9_+-]+)\s*\))?\**\s*:\s*(.+?)\s*$/i);
    if (!m) return null;
    const shell = m[1] ? shellOfTag(m[1]) : 'any';
    const rest = m[2];
    const spans = [...rest.matchAll(/`([^`]+)`/g)].map((s) => s[1].trim());
    let command;
    let expect = null;
    if (rest.trimStart().startsWith('`') && spans.length > 0) {
        command = spans[0];
        if (spans.length > 1) expect = spans[1];
    } else {
        command = rest.trim();
    }
    if (!command) return null;
    return { shell, command, expect };
}

/**
 * The teardown shell of a member: 'posix', 'powershell', or null when its OS
 * is unknown (then only untagged blocks run).
 * @param {{ os?: string, shell?: string }|null} target resolveMemberTarget()'s answer
 * @returns {'posix'|'powershell'|null}
 */
export function teardownShellOf(target) {
    const os = String((target && target.os) || '').trim().toLowerCase();
    const shell = String((target && target.shell) || '').trim().toLowerCase();
    if (!os) return null;
    if (os === 'windows' || os === 'win32') return shell === 'gitbash' ? 'posix' : 'powershell';
    return 'posix';
}

function describeShell(target, kind) {
    const os = (target && target.os) || 'unknown OS';
    const shell = (target && target.shell) || (kind === 'powershell' ? 'powershell' : kind === 'posix' ? 'sh' : 'unknown shell');
    return `${os}/${shell}`;
}

/**
 * The commands and check that apply to a member's shell, in document order.
 * @param {ReturnType<typeof parseTeardownSection>} parsed
 * @param {'posix'|'powershell'|null} kind
 * @returns {{ runnable: boolean, commands: string[], check: object|null, problem: string|null }}
 */
export function selectTeardown(parsed, kind) {
    if (!parsed || !parsed.present) return { runnable: false, commands: [], check: null, problem: 'absent' };
    const fits = (s) => s === 'any' || (kind !== null && s === kind);
    const anyCommands = parsed.blocks.some((b) => b.commands.length > 0);
    if (!anyCommands || parsed.checks.length === 0) {
        return { runnable: false, commands: [], check: null, problem: 'prose' };
    }
    const commands = parsed.blocks.filter((b) => fits(b.shell)).flatMap((b) => b.commands);
    const check = parsed.checks.find((c) => kind !== null && c.shell === kind) || parsed.checks.find((c) => c.shell === 'any') || null;
    if (commands.length === 0 || !check) return { runnable: false, commands: [], check: null, problem: 'no-match' };
    return { runnable: true, commands, check, problem: null };
}

/** Whether a Teardown text can run in at least one shell (decides if a record is written). */
export function teardownLooksRunnable(sectionText) {
    const parsed = parseTeardownSection(sectionText);
    return ['posix', 'powershell'].some((k) => selectTeardown(parsed, k).runnable);
}

function quoted(text) {
    return "'" + text + "'";
}

function clip(text) {
    const s = redactCommandSecrets(String(text ?? '')).replace(/\s+$/, '');
    return s.length > OUTPUT_MAX ? `${s.slice(0, OUTPUT_MAX)}...(cut)` : s;
}

/**
 * Runs a Teardown text on one member.
 *
 * @param {{
 *   sectionText: string|null,
 *   member: string,
 *   target: { os?: string, shell?: string }|null,
 *   exec: (opts: { member: string, command: string, label: string }) => Promise<{ ok: boolean, output?: string, error?: string|null }>,
 *   log?: Function,
 *   deadline?: number,
 * }} opts
 * @returns {Promise<{ status: 'verified'|'failed'|'not-runnable'|'absent', member: string, shell: string,
 *   reason: string|null, commands: Array<{ command: string, ok: boolean, output: string }>,
 *   check: { command: string, expect: string|null, ok: boolean, output: string }|null }>}
 */
export async function runTeardown({ sectionText, member, target, exec, log = () => {}, deadline = null }) {
    const kind = teardownShellOf(target);
    const shell = describeShell(target, kind);
    const base = { member, shell, commands: [], check: null };
    const parsed = parseTeardownSection(sectionText);
    const sel = selectTeardown(parsed, kind);
    if (!sel.runnable) {
        if (sel.problem === 'absent') return { ...base, status: 'absent', reason: null };
        const reason = sel.problem === 'prose'
            ? TEARDOWN_NOT_RUNNABLE
            : `teardown is not runnable on ${member} (${shell}): no command block and Check line for this shell`;
        return { ...base, status: 'not-runnable', reason };
    }
    const timeLeft = () => (deadline === null ? Infinity : deadline - Date.now());
    const results = [];
    let failed = null;
    for (const command of sel.commands) {
        if (timeLeft() <= 0) { failed = failed || 'the time limit ran out before every command ran'; break; }
        let res;
        try {
            res = await exec({ member, command, label: `Teardown: ${command.slice(0, 50)}`, deadline });
        } catch (err) {
            res = { ok: false, output: '', error: err && err.message ? err.message : String(err) };
        }
        const entry = { command: clip(command), ok: !!(res && res.ok), output: clip(res && res.ok ? res.output : (res && (res.error || res.output))) };
        results.push(entry);
        log(`[teardown] ${member}: '${entry.command}' -> ${entry.ok ? 'ok' : 'FAILED'}${entry.output ? `: ${entry.output}` : ''}`);
        if (!entry.ok && !failed) failed = `command '${entry.command}' failed`;
    }
    let check = null;
    if (timeLeft() > 0) {
        let res;
        try {
            res = await exec({ member, command: sel.check.command, label: `Teardown check: ${sel.check.command.slice(0, 40)}`, deadline });
        } catch (err) {
            res = { ok: false, output: '', error: err && err.message ? err.message : String(err) };
        }
        const stdout = res && res.ok ? String(res.output ?? '') : '';
        const textOk = sel.check.expect === null || stdout.includes(sel.check.expect);
        const ok = !!(res && res.ok) && textOk;
        check = { command: clip(sel.check.command), expect: sel.check.expect, ok, output: clip(res && res.ok ? stdout : (res && (res.error || res.output))) };
        const expects = check.expect !== null ? ' (expects ' + quoted(check.expect) + ')' : '';
        const printed = check.output ? ': ' + check.output : '';
        log(`[teardown] ${member}: check ${quoted(check.command)}${expects} -> ${ok ? 'passed' : 'FAILED'}${printed}`);
        if (!ok && !failed) {
            failed = !(res && res.ok)
                ? `check '${check.command}' failed`
                : `check '${check.command}' printed no '${check.expect}'`;
        }
    } else if (!failed) {
        failed = 'the time limit ran out before the check ran';
    }
    return { ...base, commands: results, check, status: failed ? 'failed' : 'verified', reason: failed };
}

/**
 * One line for logs, the run state and the final report.
 * @param {Awaited<ReturnType<typeof runTeardown>>} r
 */
export function formatTeardownResult(r) {
    if (!r) return '';
    if (r.status === 'verified') return `Teardown passed on ${r.member} (check '${r.check ? r.check.command : ''}').`;
    if (r.status === 'absent') return `No Teardown in deploy.md: nothing was stopped on ${r.member}.`;
    if (r.status === 'not-runnable') return `${r.reason}.`;
    const ran = r.commands.map((c) => `'${c.command}'`).join(', ') || '(none)';
    const expects = r.check && r.check.expect !== null ? ' (expects ' + quoted(r.check.expect) + ')' : '';
    const check = r.check
        ? `check ${quoted(r.check.command)}${expects} printed: ${r.check.output || '(nothing)'}`
        : 'check not run';
    return `Teardown FAILED on ${r.member} (${r.shell}): ${r.reason}. Commands: ${ran}; ${check}. ` +
        'The next deploy on this member may meet the old instance.';
}

// -----------------------------------------------------------------------------
// exec adapters
// -----------------------------------------------------------------------------

function limitsFor(deadline) {
    const leftS = deadline === null || deadline === undefined ? Infinity : Math.floor((deadline - Date.now()) / 1000);
    const maxTotal = Math.max(1, Math.min(TEARDOWN_COMMAND_MAX_S, leftS));
    return { timeout_s: Math.min(TEARDOWN_COMMAND_IDLE_S, maxTotal), max_total_s: maxTotal, timeoutMs: (maxTotal + 15) * 1000 };
}

/**
 * exec over the workflow's command() (the path every engine member command
 * takes: run-state activity, stop signal). Not usable after a stop.
 * @param {Function} command
 */
export function makeCommandExec(command) {
    return async ({ member, command: cmd, label, deadline = null }) => {
        const res = await command(cmd, { member_name: member, label, failSoft: true, ...limitsFor(deadline) });
        return { ok: !!(res && res.ok), output: res && typeof res.output === 'string' ? res.output : '', error: res ? res.error : 'no result' };
    };
}

/**
 * exec straight through the fleet client (as endSprintPrompts does), for the
 * end of a stopped sprint, when command() rejects every call.
 * @param {Function} callTool
 */
export function makeDirectExec(callTool) {
    const fleetApi = new ApraFleet({ callTool });
    return async ({ member, command: cmd, deadline = null }) => {
        const limits = limitsFor(deadline);
        const result = await fleetApi.executeCommand({ member_name: member, command: cmd, ...limits });
        const sc = result && result.structuredContent;
        const text = result && Array.isArray(result.content) && result.content[0] && typeof result.content[0].text === 'string' ? result.content[0].text : '';
        const failure = result ? commandFailureOf(result) : { message: 'no result' };
        if (failure) return { ok: false, output: '', error: failure.message || text || 'execute_command failed' };
        const exitCode = sc && typeof sc.exitCode === 'number' ? sc.exitCode : null;
        const stdout = sc && typeof sc.stdout === 'string' ? sc.stdout : text;
        if (exitCode !== null && exitCode !== 0) return { ok: false, output: stdout, error: `Exit code ${exitCode}: ${text}` };
        return { ok: true, output: stdout, error: null };
    };
}

// -----------------------------------------------------------------------------
// Instance records
// -----------------------------------------------------------------------------

/** Default directory of the per-member instance records. */
export function defaultInstanceRecordDir(env = process.env) {
    return path.join(getFleetDataDir(env), 'sprint-instances');
}

/**
 * Per-member "an instance may be up" records, one JSON file per member.
 * Never throws: a record that cannot be read counts as none (and is logged).
 * @param {{ dir?: string, log?: Function }} [opts]
 */
export function createInstanceRecords({ dir = defaultInstanceRecordDir(), log = () => {} } = {}) {
    const safeOf = (v, n) => String(v).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, n);
    const prefixOf = (member) => `${safeOf(member, 60)}-${createHash('sha1').update(String(member)).digest('hex').slice(0, 8)}--`;
    // One file per member AND sprint, so two sprints never overwrite each
    // other's record (a live sprint's is left alone, see the controller).
    const fileOf = (member, sprintId) => path.join(dir,
        `${prefixOf(member)}${safeOf(sprintId, 60)}-${createHash('sha1').update(String(sprintId)).digest('hex').slice(0, 6)}.json`);
    const readFile = (file, member) => {
        try {
            if (!fs.existsSync(file)) return null;
            const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
            return rec && typeof rec === 'object' && rec.member === member ? rec : null;
        } catch (err) {
            log(`[teardown] could not read the instance record ${file} (treated as none): ${err && err.message ? err.message : err}`);
            return null;
        }
    };
    return {
        path: fileOf,
        read(member, sprintId) { return readFile(fileOf(member, sprintId), member); },
        /** Every record of this member, of any sprint. */
        list(member) {
            let names = [];
            try { names = fs.existsSync(dir) ? fs.readdirSync(dir) : []; } catch { names = []; }
            const prefix = prefixOf(member);
            return names.filter((n) => n.startsWith(prefix) && n.endsWith('.json'))
                .map((n) => readFile(path.join(dir, n), member)).filter(Boolean);
        },
        write(member, rec) {
            const file = fileOf(member, rec.sprintId);
            try {
                fs.mkdirSync(dir, { recursive: true });
                const tmp = `${file}.${process.pid}.tmp`;
                fs.writeFileSync(tmp, JSON.stringify({ ...rec, member }, null, 2));
                fs.renameSync(tmp, file);
                return true;
            } catch (err) {
                log(`[teardown] WARNING: could not write the instance record ${file}: ${err && err.message ? err.message : err}. A crash before the next teardown leaves the instance unknown to the next sprint.`);
                return false;
            }
        },
        clear(member, sprintId) {
            const file = fileOf(member, sprintId);
            try { fs.rmSync(file, { force: true }); } catch (err) {
                log(`[teardown] WARNING: could not remove the instance record ${file}: ${err && err.message ? err.message : err}`);
            }
        },
    };
}

function pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch (err) { return !!(err && err.code === 'EPERM'); }
}

// -----------------------------------------------------------------------------
// Base deploy.md read (sprint start)
// -----------------------------------------------------------------------------

/**
 * deploy.md as it is at the tip of origin/<base> now, read on `member`.
 * @param {{ exec: Function, member: string, baseBranch: string, gitRefPath?: (cmd: string) => string }} opts
 * @returns {Promise<{ ok: boolean, sha: string|null, text: string|null, absent: boolean, error: string|null }>}
 */
export async function readBaseDeployMd({ exec, member, baseBranch, gitRefPath = (c) => c }) {
    const fail = (error, sha = null) => ({ ok: false, sha, text: null, absent: false, error });
    const rev = await exec({ member, command: `git rev-parse --verify origin/${baseBranch}`, label: 'Teardown: base commit' });
    const sha = rev && rev.ok ? String(rev.output || '').trim().split(/\s+/)[0] : '';
    if (!/^[0-9a-f]{40}$/i.test(sha)) return fail(`origin/${baseBranch} did not resolve to a commit (${clip(rev && (rev.error || rev.output)) || 'no output'})`);
    const ls = await exec({ member, command: `git ls-tree --name-only ${sha} -- deploy.md`, label: 'Teardown: deploy.md at base' });
    if (!ls || !ls.ok) return fail(`could not list deploy.md at ${sha} (${clip(ls && (ls.error || ls.output))})`, sha);
    if (String(ls.output || '').trim() === '') return { ok: true, sha, text: null, absent: true, error: null };
    const show = await exec({ member, command: gitRefPath(`git show ${sha}:deploy.md`), label: 'Teardown: read deploy.md at base' });
    if (!show || !show.ok) return fail(`could not read deploy.md at ${sha} (${clip(show && (show.error || show.output))})`, sha);
    return { ok: true, sha, text: String(show.output || ''), absent: false, error: null };
}

// -----------------------------------------------------------------------------
// The controller: every placement calls into this one object.
// -----------------------------------------------------------------------------

/**
 * @param {{
 *   sprintId: string,
 *   base: { sha: string|null, sectionText: string|null },
 *   exec: Function,                       // command()-backed exec (in-cycle)
 *   directExec?: Function|null,           // fleet-client exec (after a stop)
 *   resolveTarget: (member: string) => Promise<{ os?: string, shell?: string }|null>,
 *   records: ReturnType<typeof createInstanceRecords>,
 *   log?: Function,
 *   publish?: (state: object) => void,    // run-state publisher
 *   isStopped?: () => boolean,
 *   pid?: number,
 *   isPidAlive?: (pid: number) => boolean,
 * }} opts
 */
export function createTeardownController({
    sprintId, base, exec, directExec = null, resolveTarget, records,
    log = () => {}, publish = () => {}, isStopped = () => false,
    pid = process.pid, isPidAlive = pidAlive,
}) {
    const sectionText = base && typeof base.sectionText === 'string' ? base.sectionText : null;
    const baseRunnable = sectionText !== null && teardownLooksRunnable(sectionText);
    /** Every teardown outcome this sprint, in order. */
    const events = [];
    /** member -> whether a teardown was attempted after the last deploy dispatch. */
    const attemptedSinceDeploy = new Map();
    const notRunnableLogged = new Set();

    const execNow = () => ((isStopped() && directExec) ? directExec : exec);

    function record(event) {
        events.push(event);
        try {
            publish({
                events: events.map((e) => ({ cycle: e.cycle, member: e.member, when: e.when, status: e.status, message: e.message, foreignSprintId: e.foreignSprintId || null })),
                warnings: warnings(),
            });
        } catch { /* the run state is best-effort */ }
    }

    async function targetOf(member) {
        try { return await resolveTarget(member); } catch { return null; }
    }

    async function runOne({ member, text, when, cycle, foreignSprintId = null, deadline = null }) {
        const target = await targetOf(member);
        let r;
        try {
            r = await runTeardown({ sectionText: text, member, target, exec: execNow(), log, deadline });
        } catch (err) {
            r = { status: 'failed', member, shell: describeShell(target, teardownShellOf(target)), reason: err && err.message ? err.message : String(err), commands: [], check: null };
        }
        const message = formatTeardownResult(r);
        const event = { cycle, member, when, status: r.status, message, result: r, foreignSprintId };
        record(event);
        if (r.status === 'failed') log(`[teardown] WARNING: ${message}`);
        else if (r.status === 'verified') log(`[teardown] ${message}`);
        return event;
    }

    /** Runs the record's teardown; on failure, the current base text once more when it differs. */
    async function tearDownRecord({ member, rec, when, cycle, deadline = null }) {
        const foreign = rec.sprintId && rec.sprintId !== sprintId ? rec.sprintId : null;
        if (foreign) log(`[teardown] an instance recorded by sprint ${foreign} (base ${rec.baseSha || 'unknown'}) was found on ${member}; running its teardown first.`);
        let ev = await runOne({ member, text: rec.teardown, when, cycle, foreignSprintId: foreign, deadline });
        if (ev.status === 'failed' && sectionText !== null && sectionText !== rec.teardown && baseRunnable) {
            log(`[teardown] the recorded teardown failed on ${member}; trying this sprint's base Teardown once.`);
            ev = await runOne({ member, text: sectionText, when: `${when} (base text)`, cycle, foreignSprintId: foreign, deadline });
        }
        if (ev.status === 'verified' || ev.status === 'not-runnable' || ev.status === 'absent') records.clear(member, rec.sprintId);
        attemptedSinceDeploy.set(member, true);
        return ev;
    }

    /**
     * Records of other sprints on this member, split by whether their engine
     * is gone (a crash or an end without a passed teardown: torn down here)
     * or still running (left alone; it tears down its own). A record whose
     * pid was reused by another process stays until that process ends.
     */
    function foreignRecords(member) {
        const all = records.list(member).filter((r) => r.sprintId !== sprintId);
        const live = all.filter((r) => r.pid && r.pid !== pid && isPidAlive(r.pid));
        for (const r of live) {
            log(`[teardown] ${member} has an instance record of sprint ${r.sprintId}, whose engine (pid ${r.pid}) is still running; it is left alone.`);
        }
        return all.filter((r) => !live.includes(r));
    }

    return {
        baseRunnable,
        hasTeardown: sectionText !== null,
        events: () => events.slice(),
        recordPath: (member) => records.path(member, sprintId),

        /** Sprint start: a record left by an earlier sprint (crash) is torn down first. */
        async recoverLeftover({ member }) {
            const out = [];
            for (const rec of foreignRecords(member)) {
                out.push(await tearDownRecord({ member, rec, when: 'sprint start (left by an earlier sprint)', cycle: 0 }));
            }
            return out;
        },

        /**
         * Before a deploy dispatch: tears down a recorded instance first; a
         * teardown that ran and failed blocks this deploy. Then writes this
         * deploy's record.
         * @returns {Promise<{ proceed: boolean, reason: string|null, event: object|null }>}
         */
        async beforeDeploy({ member, cycle }) {
            let event = null;
            const own = records.read(member, sprintId);
            for (const rec of [...(own ? [own] : []), ...foreignRecords(member)]) {
                event = await tearDownRecord({ member, rec, when: 'before deploy', cycle });
                if (event.status === 'failed') {
                    return {
                        proceed: false,
                        event,
                        reason: `deploy not started: the teardown before it failed again on ${member}, so the old instance may still be up -- ${event.message} ` +
                            `Fix the Teardown or stop the instance, then remove ${records.path(member, rec.sprintId)}.`,
                    };
                }
            }
            if (baseRunnable) {
                records.write(member, { sprintId, pid, baseSha: base.sha || null, teardown: sectionText, writtenAt: new Date().toISOString(), cycle });
            }
            attemptedSinceDeploy.set(member, false);
            return { proceed: true, reason: null, event };
        },

        /** After deploy (+ integration test) or a failed deploy. */
        async afterDeploy({ member, cycle, when = 'after integration test' }) {
            attemptedSinceDeploy.set(member, true);
            const rec = records.read(member, sprintId);
            if (rec) return tearDownRecord({ member, rec, when, cycle });
            if (sectionText !== null && !baseRunnable) {
                const ev = { cycle, member, when, status: 'not-runnable', message: `${TEARDOWN_NOT_RUNNABLE}.`, result: null };
                if (!notRunnableLogged.has(member)) {
                    notRunnableLogged.add(member);
                    log(`[teardown] WARNING: deploy.md's Teardown on the base branch is not run: ${TEARDOWN_NOT_RUNNABLE}.`);
                    record(ev);
                }
                return ev;
            }
            if (baseRunnable && !rec) {
                // Runnable somewhere, but not in this member's shell: record why once.
                const target = await targetOf(member);
                const sel = selectTeardown(parseTeardownSection(sectionText), teardownShellOf(target));
                if (!sel.runnable && !notRunnableLogged.has(member)) {
                    notRunnableLogged.add(member);
                    const message = `teardown is not runnable on ${member} (${describeShell(target, teardownShellOf(target))}): no command block and Check line for this shell.`;
                    log(`[teardown] WARNING: ${message}`);
                    const ev = { cycle, member, when, status: 'not-runnable', message, result: null };
                    record(ev);
                    return ev;
                }
            }
            return null;
        },

        /**
         * Sprint end (normal end, abort, stop): every member with a record of
         * this sprint whose teardown has not been attempted since its last
         * deploy. `deadline` bounds the whole call (stop time limits).
         */
        async atEnd({ members, cycle = null, deadline = null, when = 'sprint end' }) {
            const out = [];
            for (const member of members) {
                if (attemptedSinceDeploy.get(member) !== false) continue;
                const rec = records.read(member, sprintId);
                if (!rec) { attemptedSinceDeploy.set(member, true); continue; }
                if (deadline !== null && Date.now() >= deadline) {
                    log(`[teardown] WARNING: no time left to run the teardown on ${member} at the end of the sprint; the instance record ${records.path(member, sprintId)} stays for the next sprint.`);
                    continue;
                }
                attemptedSinceDeploy.set(member, true);
                const ev = await runOne({ member, text: rec.teardown, when, cycle, deadline });
                if (ev.status !== 'failed') records.clear(member, sprintId);
                out.push(ev);
            }
            return out;
        },

        /** Failure warnings for the end result (one per failed teardown). */
        warnings,
    };

    function warnings() {
        // A not-runnable Teardown is reported in the log, the run state and
        // the per-cycle record, but is no end-result warning: a target with a
        // prose Teardown ends as it did before the engine ran teardowns.
        return events.filter((e) => e.status === 'failed').map((e) => e.message);
    }
}
