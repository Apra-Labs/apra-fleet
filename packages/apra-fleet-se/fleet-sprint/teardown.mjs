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
//      A fence's language is the first word of its info string (```sh
//      title=stop is an sh block); a fence closes only on a bare fence of
//      the same kind. A fence never closed, or a Check line whose command or
//      expected text is not in backticks, makes the section not runnable:
//      nothing the parser does not fully understand is executed.
// Success = every selected command exits 0, and the check passes: with an
// expected text, the check ran to an exit code (any) and its stdout contains
// the text; without one, the check exits 0. Each line of a block is its own
// execute_command call (a `cd` or a variable does not carry over).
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
// WHICH SHELL. Chosen by the member's settled SHELL, not its OS: a Windows
// member whose shell is Git Bash ('gitbash') is POSIX; a Windows member with
// any other (or no) recorded shell is PowerShell, the same rule
// se-os-commands.mjs getSeCommands() applies. A member whose OS/shell could
// not be resolved runs nothing -- never a guess -- and that is reported.
//
// THE INSTANCE RECORD. Before every deploy dispatch the engine writes a small
// record (member, target repository, sprint id, engine pid, base commit,
// times) under the fleet data directory; a verified teardown removes it. A
// record never holds command text: this sprint tears down with the text it
// froze at start, and a record an earlier sprint left (crash, kill, reboot)
// is torn down with deploy.md re-read at the record's base commit in the
// member's clone (content addressed by sha, and only when that commit is on
// the base branch). Records of another repository are never touched.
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
import { normalizeRemoteUrl, remoteAddressLine } from './beads-identity.mjs';
import { isPidAlive as isEnginePidAlive } from './sprint-lock.mjs';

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

/*
 * The Markdown rule of the Teardown section. It is stricter than CommonMark
 * on purpose: the engine runs these commands outside any AI permission rule,
 * so a line runs only when every Markdown reader sees it as a command.
 *
 * - Only a fence at the very start of a line (no indent) at the section's top
 *   level opens a runnable block. A fence-like line that is indented (spaces
 *   or a tab), quoted (`> `), in a list item (`- `, `1. `) or inside another
 *   fence makes the section not runnable.
 * - A line that starts with an HTML tag makes the section not runnable (HTML
 *   blocks can hide or show fences in ways readers disagree on).
 * - HTML comments (`<!-- ... -->`) are removed before anything else; a
 *   comment that is never closed makes the section not runnable.
 * - A Check line is read only at the top level (0-3 spaces, an optional
 *   `-`/`*`/`+` bullet). A Check line that is quoted, indented as code, in a
 *   numbered list or inside a fence makes the section not runnable, and so
 *   does a Check line turned into a setext heading by a `---` under it.
 * - The section ends at the next level-1 or level-2 heading, ATX (`#`, `##`)
 *   or setext (a text line underlined with `===` or `---`). A second Teardown
 *   heading anywhere in deploy.md makes the section not runnable.
 * Every such issue names the line; a section with an issue runs nothing.
 */

/** A line that starts a fence once its indent, quote markers and list markers are removed. */
const FENCE_LIKE = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t>]+)*(`{3,}|~{3,})/;
/** Indent, quote markers and list markers in front of a line's content. */
const BLOCK_PREFIX = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t>]+)*/;
/** An HTML block start other than a comment (the comment is removed first). */
const HTML_START = /^ {0,3}<(?:[A-Za-z][A-Za-z0-9-]*(?=[\s/>]|$)|\/[A-Za-z]|[?!])/;
/** An ATX heading: level and text. */
const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
/** A setext underline (also a thematic break when no text line is above it). */
const UNDERLINE = /^ {0,3}(=+|-+)[ \t]*$/;
/** A thematic break or underline-like line: never the text of a setext heading. */
const BREAK_LIKE = /^ {0,3}([-*_=])(?:[ \t]*\1){2,}[ \t]*$/;

/** A fence open with 0-3 spaces of indent (CommonMark), or none when maxIndent is 0: its marker and info string's first word. */
function fenceOpenOf(line, maxIndent = 3) {
    const m = String(line).match(maxIndent === 0 ? /^(`{3,}|~{3,})(.*)$/ : /^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!m) return null;
    const info = m[2].trim();
    // CommonMark: a backtick fence's info string has no backtick.
    if (m[1][0] === '`' && info.includes('`')) return null;
    return { marker: m[1], tag: info.split(/\s+/)[0] || '' };
}

/** Whether `line` closes the fence `open`: 0-3 spaces, the same character, at least as long, nothing else. */
function closesFence(line, open) {
    const m = String(line).match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
    return !!m && m[1][0] === open.marker[0] && m[1].length >= open.marker.length;
}

/**
 * Removes HTML comments from one line outside a fence. `state.open` carries
 * a comment across lines; `state.line` is the index it opened on.
 */
function stripComments(line, state, index) {
    let out = '';
    let rest = String(line);
    while (rest.length > 0) {
        if (state.open) {
            const j = rest.indexOf('-->');
            if (j < 0) return out;
            rest = rest.slice(j + 3);
            state.open = false;
        } else {
            const i = rest.indexOf('<!--');
            if (i < 0) return out + rest;
            out += rest.slice(0, i);
            rest = rest.slice(i + 4);
            state.open = true;
            state.line = index;
        }
    }
    return out;
}

function isTeardownTitle(text) {
    return String(text || '').trim().toLowerCase() === TEARDOWN_HEADING.toLowerCase();
}

/**
 * Classifies deploy.md lines for finding headings: each line is
 * 'blank', 'fence' (an open, body or close line), 'comment' (all comment),
 * 'atx' (with level and text) or 'text'.
 */
function classifyLines(lines) {
    const out = [];
    let fence = null;
    const comment = { open: false, line: -1 };
    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        if (fence) {
            if (closesFence(raw, fence)) fence = null;
            out.push({ kind: 'fence', raw, commentOpen: false });
            continue;
        }
        const had = comment.open || raw.includes('<!--');
        const text = stripComments(raw, comment, i);
        const commentOpen = comment.open;
        if (!text.trim()) { out.push({ kind: had && raw.trim() ? 'comment' : 'blank', raw, commentOpen }); continue; }
        const open = fenceOpenOf(text);
        if (open) { fence = open; out.push({ kind: 'fence', raw, commentOpen }); continue; }
        const atx = text.match(ATX);
        if (atx) { out.push({ kind: 'atx', level: atx[1].length, title: atx[2] || '', raw, commentOpen }); continue; }
        out.push({ kind: 'text', text, raw, commentOpen });
    }
    return out;
}

/** The setext level an underline at `i` gives the line above it, or 0. */
function setextLevelAt(cls, i) {
    if (i < 1 || cls[i].kind !== 'text') return 0;
    const m = cls[i].text.match(UNDERLINE);
    if (!m) return 0;
    const prev = cls[i - 1];
    if (prev.kind !== 'text' || BREAK_LIKE.test(prev.text)) return 0;
    return m[1][0] === '=' ? 1 : 2;
}

/** Where a Teardown heading is at `i`: the first line after it, or -1. */
function teardownStartAt(cls, i) {
    const c = cls[i];
    if (c.kind === 'atx' && c.level === 2 && isTeardownTitle(c.title)) return i + 1;
    if (setextLevelAt(cls, i) === 2 && isTeardownTitle(cls[i - 1].text) && (i < 2 || cls[i - 2].kind !== 'text')) return i + 1;
    return -1;
}

/**
 * The body of deploy.md's Teardown section (text after the Teardown heading
 * up to the next level-1 or level-2 heading, ATX or setext, outside a code
 * fence and HTML comment), or null when the section is absent. A second
 * Teardown heading in deploy.md is appended to the body as a `## Teardown`
 * line, which parseTeardownSection() reports as an issue. A comment left open
 * on the heading line is carried into the body (`<!--` before its first
 * line), and a setext heading whose text is a Check line stays in the body,
 * where it is an issue too.
 * @param {string} deployMd
 * @returns {string|null}
 */
export function extractTeardownSection(deployMd) {
    const lines = String(deployMd ?? '').replace(/\r\n?/g, '\n').split('\n');
    const cls = classifyLines(lines);
    let start = -1;
    for (let i = 0; i < cls.length && start < 0; i++) start = teardownStartAt(cls, i);
    if (start < 0) return null;
    let end = lines.length;
    for (let j = start; j < cls.length; j++) {
        if (cls[j].kind === 'atx' && cls[j].level <= 2) { end = j; break; }
        if (setextLevelAt(cls, j) > 0) { end = checkLike(cls[j - 1].text) ? j + 1 : j - 1; break; }
    }
    const out = lines.slice(start, Math.max(start, end));
    if (cls[start - 1].commentOpen) {
        if (out.length === 0) out.push('');
        out[0] = `<!--${out[0]}`;
    }
    for (let k = end; k < cls.length; k++) {
        if (teardownStartAt(cls, k) >= 0) { out.push(`## ${TEARDOWN_HEADING} (a second Teardown heading, deploy.md line ${k + 1})`); break; }
    }
    return out.join('\n');
}

/** A line that reads as a Check line once its indent, quote and list markers are removed. */
function checkLike(text) {
    return parseCheckLine(String(text).replace(BLOCK_PREFIX, '')) !== null;
}

/**
 * Parses a Teardown section body under the rule above. Anything the parser
 * does not fully understand is an issue naming the line, and a section with
 * an issue is not runnable: nothing in it is executed.
 * @param {string|null} section extractTeardownSection()'s result
 * @returns {{ present: boolean, blocks: Array<{ shell: string, tag: string, commands: string[] }>,
 *   checks: Array<{ shell: string, command: string, expect: string|null }>, issues: string[] }}
 */
export function parseTeardownSection(section) {
    if (section == null) return { present: false, blocks: [], checks: [], issues: [] };
    const blocks = [];
    const checks = [];
    const issues = [];
    const at = (i, raw) => `line ${i + 1} of the Teardown section ("${clipLine(raw)}")`;
    const lines = String(section).replace(/\r\n?/g, '\n').split('\n');
    let fence = null;
    let prevText = false;
    const comment = { open: false, line: -1 };
    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        if (fence) {
            if (closesFence(raw, fence.open)) { blocks.push(fence.block); fence = null; prevText = false; continue; }
            if (FENCE_LIKE.test(raw)) { issues.push(`${at(i, raw)} is a fence inside another code fence`); continue; }
            if (checkLike(raw)) { issues.push(`${at(i, raw)} is a Check line inside a code fence`); continue; }
            const line = raw.trim();
            if (line && !line.startsWith('#')) fence.block.commands.push(line);
            continue;
        }
        const had = comment.open || raw.includes('<!--');
        const text = stripComments(raw, comment, i);
        const afterText = prevText;
        prevText = false;
        if (!text.trim()) continue;
        if (had && (FENCE_LIKE.test(text) || checkLike(text))) {
            issues.push(`${at(i, raw)} puts a code fence or Check line on a line with an HTML comment`);
            continue;
        }
        if (HTML_START.test(text)) {
            issues.push(`${at(i, raw)} starts with an HTML tag; write the Teardown without HTML`);
            continue;
        }
        if (afterText && UNDERLINE.test(text)) {
            issues.push(`${at(i, raw)} underlines the line above it into a heading; put a blank line before it`);
            continue;
        }
        const atx = text.match(ATX);
        if (atx && atx[1].length <= 2) {
            issues.push(isTeardownTitle(String(atx[2] || '').replace(/\s*\(a second Teardown heading.*$/, ''))
                ? `deploy.md has more than one Teardown section: "${clipLine(raw)}"`
                : `${at(i, raw)} is a heading inside the Teardown section`);
            continue;
        }
        const open = fenceOpenOf(text, 0);
        if (open) { fence = { open, line: i, block: { shell: shellOfTag(open.tag), tag: open.tag, commands: [] } }; continue; }
        prevText = true;
        if (FENCE_LIKE.test(text)) {
            issues.push(`${at(i, raw)} is a code fence that is indented, quoted or in a list; only a fence at the start of a line runs`);
            continue;
        }
        const check = parseCheckLine(text);
        if (check && check.problem) issues.push(check.problem);
        else if (check) checks.push(check);
        else if (checkLike(text)) issues.push(`${at(i, raw)} is a Check line that is quoted, indented as code or in a numbered list; write it at the start of a line`);
    }
    if (fence) issues.push(`a code fence (${fence.open.marker}${fence.open.tag}) is never closed: it opens on ${at(fence.line, lines[fence.line])}`);
    if (comment.open) issues.push(`an HTML comment opened on ${at(comment.line, lines[comment.line])} is never closed`);
    return { present: true, blocks, checks, issues };
}

/**
 * One `Check:` line, or null when the line is no Check line. `Check (sh):` /
 * `Check (powershell):` applies to that shell only; bold or italic markers
 * around the label (`**Check:**`) are allowed. A Check line whose command is
 * not in backticks, or with text after the command but no expected text in
 * backticks, comes back as `{ problem }` and makes the Teardown not runnable.
 * @param {string} raw
 */
export function parseCheckLine(raw) {
    const m = String(raw).match(/^ {0,3}(?:[-*+]\s+)?[*_]*Check(?:\s*\(\s*([A-Za-z0-9_+-]+)\s*\))?[*_]*\s*:[*_]*\s*(.*?)\s*$/i);
    if (!m) return null;
    const shell = m[1] ? shellOfTag(m[1]) : 'any';
    const rest = m[2];
    const spans = [...rest.matchAll(/`([^`]+)`/g)];
    // Prose ("Check: make sure nothing runs") is never run as a command.
    if (!rest.startsWith('`') || spans.length === 0 || !spans[0][1].trim()) {
        return { problem: `the Check line "${clipLine(raw)}" has no command in backticks` };
    }
    const command = spans[0][1].trim();
    const after = rest.slice(spans[0].index + spans[0][0].length).trim();
    if (spans.length < 2 && after) {
        return { problem: `the Check line "${clipLine(raw)}" has text after the command but no expected text in backticks` };
    }
    return { shell, command, expect: spans.length > 1 ? spans[1][1].trim() || null : null };
}

function clipLine(raw) {
    const t = String(raw).trim();
    return t.length > 80 ? `${t.slice(0, 80)}...` : t;
}

/**
 * Why a Teardown text is not runnable in any shell, or null when it is
 * runnable somewhere (or absent).
 * @param {string|null} sectionText
 */
export function teardownProblem(sectionText) {
    if (sectionText == null) return null;
    const parsed = parseTeardownSection(sectionText);
    if (parsed.issues.length > 0) return `teardown is not runnable: ${parsed.issues.join('; ')}`;
    return teardownLooksRunnable(sectionText) ? null : TEARDOWN_NOT_RUNNABLE;
}

/**
 * The teardown shell of a member: 'posix', 'powershell', or null when its OS
 * is unknown (then nothing runs).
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
    const shell = (target && target.shell) || (kind === 'powershell' ? 'powershell' : kind === 'posix' ? 'sh' : 'shell unknown');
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
    if (parsed.issues && parsed.issues.length > 0) return { runnable: false, commands: [], check: null, problem: 'malformed', issues: parsed.issues };
    const fits = (s) => s === 'any' || (kind !== null && s === kind);
    const anyCommands = parsed.blocks.some((b) => b.commands.length > 0);
    if (!anyCommands || parsed.checks.length === 0) {
        return { runnable: false, commands: [], check: null, problem: 'prose' };
    }
    if (kind === null) return { runnable: false, commands: [], check: null, problem: 'no-shell' };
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
        return { ...base, status: 'not-runnable', reason: notRunnableReason(sel.problem, member, shell, sel.issues), problem: sel.problem };
    }
    const timeLeft = () => (deadline === null ? Infinity : deadline - Date.now());
    const results = [];
    let failed = null;
    let cancelled = false;
    for (const command of sel.commands) {
        if (timeLeft() <= 0) { failed = failed || 'the time limit ran out before every command ran'; break; }
        let res;
        try {
            res = await exec({ member, command, label: `Teardown: ${command.slice(0, 50)}`, deadline });
        } catch (err) {
            res = { ok: false, output: '', error: err && err.message ? err.message : String(err), exitCode: null };
        }
        if (res && res.cancelled) { cancelled = true; break; }
        const entry = { command: clip(command), ok: !!(res && res.ok), output: clip(res && res.ok ? res.output : (res && (res.error || res.output))) };
        results.push(entry);
        log(`[teardown] ${member}: '${entry.command}' -> ${entry.ok ? 'ok' : 'FAILED'}${entry.output ? `: ${entry.output}` : ''}`);
        if (!entry.ok && !failed) failed = `command '${entry.command}' failed`;
    }
    let check = null;
    if (cancelled) {
        failed = failed || 'the sprint was stopped during the teardown';
    } else if (timeLeft() > 0) {
        let res;
        try {
            res = await exec({ member, command: sel.check.command, label: `Teardown check: ${sel.check.command.slice(0, 40)}`, deadline });
        } catch (err) {
            res = { ok: false, output: '', error: err && err.message ? err.message : String(err), exitCode: null };
        }
        if (res && res.cancelled) { cancelled = true; failed = failed || 'the sprint was stopped during the teardown'; }
        // With an expected text the text decides, whatever the exit code (a
        // "gone" probe such as curl or pgrep exits non-zero when nothing
        // runs); the check must still have run to an exit code -- a timeout,
        // a transport failure or a stop is no answer. Without one, exit 0.
        const ranToExit = !!(res && (res.ok || typeof res.exitCode === 'number'));
        const stdout = ranToExit ? String(res.output ?? '') : '';
        const ok = sel.check.expect !== null ? (ranToExit && stdout.includes(sel.check.expect)) : !!(res && res.ok);
        check = { command: clip(sel.check.command), expect: sel.check.expect, ok, output: clip(ranToExit && stdout ? stdout : (res && (res.error || res.output))) };
        const expects = check.expect !== null ? ' (expects ' + quoted(check.expect) + ')' : '';
        const printed = check.output ? ': ' + check.output : '';
        log(`[teardown] ${member}: check ${quoted(check.command)}${expects} -> ${ok ? 'passed' : 'FAILED'}${printed}`);
        if (!ok && !failed) {
            failed = (!ranToExit || check.expect === null)
                ? `check '${check.command}' failed`
                : `check '${check.command}' printed no '${check.expect}'`;
        }
    } else if (!failed) {
        failed = 'the time limit ran out before the check ran';
    }
    return { ...base, commands: results, check, status: failed ? 'failed' : 'verified', reason: failed, ran: true, cancelled };
}

function notRunnableReason(problem, member, shell, issues = []) {
    if (problem === 'prose') return TEARDOWN_NOT_RUNNABLE;
    if (problem === 'malformed') return `teardown is not runnable: ${issues.join('; ')}`;
    if (problem === 'no-shell') return `teardown is not runnable on ${member} (shell unknown): the member's OS and shell could not be resolved`;
    return `teardown is not runnable on ${member} (${shell}): no command block and Check line for this shell`;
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


/** execute_command limits for one call, never past `deadline` (stop budget). */
export function limitsFor(deadline, now = Date.now()) {
    const leftMs = deadline === null || deadline === undefined ? Infinity : deadline - now;
    const maxTotal = Math.max(1, Math.min(TEARDOWN_COMMAND_MAX_S, Math.floor(leftMs / 1000)));
    return {
        timeout_s: Math.min(TEARDOWN_COMMAND_IDLE_S, maxTotal),
        max_total_s: maxTotal,
        // The client gives up at the deadline too, not 15 s after it.
        timeoutMs: Math.max(1000, Math.min((maxTotal + 15) * 1000, leftMs)),
    };
}

/** The stdout part of an execute_command text (no exit-code line, no stderr). */
export function stdoutOfText(text) {
    // execute_command's text is `Exit code: N\n<stdout>[\n[stderr]\n<stderr>]`,
    // or `(no output)` in place of both (src/tools/execute-command.ts).
    let t = String(text ?? '');
    if (!/^Exit code: -?\d+\r?\n/.test(t)) return t;
    t = t.replace(/^Exit code: -?\d+\r?\n/, '');
    if (t.startsWith('[stderr]\n')) return '';
    const cut = t.indexOf('\n[stderr]\n');
    if (cut >= 0) t = t.slice(0, cut);
    return t === '(no output)' ? '' : t;
}

/**
 * exec over the workflow's command() (the path every engine member command
 * takes: run-state activity, stop signal). A non-zero exit keeps its exit
 * code and stdout (the Check rule needs both); a stop is marked cancelled.
 * @param {Function} command
 */
export function makeCommandExec(command) {
    return async ({ member, command: cmd, label, deadline = null }) => {
        try {
            const out = await command(cmd, { member_name: member, label, ...limitsFor(deadline) });
            const text = typeof out === 'string' ? out : (out && typeof out.output === 'string' ? out.output : '');
            return { ok: true, output: stdoutOfText(text), exitCode: 0, error: null };
        } catch (err) {
            const message = err && err.message ? err.message : String(err);
            if (err && (err.code === 'CANCELLED' || (err.constructor && err.constructor.name === 'CancelledError'))) return { ok: false, output: '', exitCode: null, error: message, cancelled: true };
            const d = err && err.details;
            const exitCode = d && typeof d.exitCode === 'number' ? d.exitCode : null;
            return { ok: false, output: exitCode !== null ? stdoutOfText(d.text) : '', exitCode, error: message };
        }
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
        let result;
        try {
            result = await fleetApi.executeCommand({ member_name: member, command: cmd, ...limitsFor(deadline) });
        } catch (err) {
            return { ok: false, output: '', exitCode: null, error: err && err.message ? err.message : String(err) };
        }
        const sc = result && result.structuredContent;
        const text = result && Array.isArray(result.content) && result.content[0] && typeof result.content[0].text === 'string' ? result.content[0].text : '';
        // A failure with no exit code (timeout, transport, refused) first, as
        // the workflow's command() does: its exitCode -1 is no answer.
        const failure = result ? commandFailureOf(result) : { message: 'no result' };
        if (failure) return { ok: false, output: '', exitCode: null, error: failure.message || text || 'execute_command failed' };
        const exitCode = sc && typeof sc.exitCode === 'number' ? sc.exitCode : null;
        const stdout = sc && typeof sc.stdout === 'string' ? sc.stdout : stdoutOfText(text);
        if (exitCode !== null && exitCode !== 0) return { ok: false, output: stdout, exitCode, error: `Exit code ${exitCode}: ${text}` };
        return { ok: true, output: stdout, exitCode: exitCode ?? 0, error: null };
    };
}

// -----------------------------------------------------------------------------
// Target repository key
// -----------------------------------------------------------------------------

/**
 * The repository key records are tied to: the normalized origin address of
 * the member's clone, or null when the answer is no address (then no record
 * is kept or acted on).
 * @param {string} getUrlOutput the output of `git remote get-url origin`
 */
export function repoKeyOf(getUrlOutput) {
    const line = remoteAddressLine(getUrlOutput);
    const looksLikeRemote = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(line) || /^[\w.-]+@[\w.-]+:\S+$/.test(line)
        || /^(\/|[A-Za-z]:[\\/]|\.{1,2}[\\/])\S*$/.test(line);
    if (!looksLikeRemote) return null;
    const key = normalizeRemoteUrl(line);
    return key || null;
}

// -----------------------------------------------------------------------------
// Instance records
// -----------------------------------------------------------------------------

/**
 * Default directory of the instance records: APRA_FLEET_SPRINT_INSTANCE_DIR
 * when set (the test harness gives every mock sprint its own), else
 * <fleet data dir>/sprint-instances.
 */
export function defaultInstanceRecordDir(env = process.env) {
    const own = typeof env.APRA_FLEET_SPRINT_INSTANCE_DIR === 'string' ? env.APRA_FLEET_SPRINT_INSTANCE_DIR.trim() : '';
    return own ? path.resolve(own) : path.join(getFleetDataDir(env), 'sprint-instances');
}

const SHA_RE = /^[0-9a-f]{40}$/i;

/**
 * "An instance may be up" records: one JSON file per member + repository +
 * sprint. A record holds no command text. Never throws: a record that
 * cannot be read or does not validate counts as none (and is logged).
 * @param {{ dir?: string, log?: Function }} [opts]
 */
export function createInstanceRecords({ dir = defaultInstanceRecordDir(), log = () => {} } = {}) {
    const safeOf = (v, n) => String(v).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, n);
    const h = (v, n) => createHash('sha1').update(String(v)).digest('hex').slice(0, n);
    const prefixOf = (member, repoKey) => `${safeOf(member, 40)}-${h(member, 8)}--${h(repoKey, 10)}--`;
    const fileOf = (member, repoKey, sprintId) => path.join(dir, `${prefixOf(member, repoKey)}${safeOf(sprintId, 60)}-${h(sprintId, 6)}.json`);
    const readFile = (file, member, repoKey) => {
        try {
            if (!fs.existsSync(file)) return null;
            const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (!raw || typeof raw !== 'object' || raw.member !== member || raw.repoKey !== repoKey || typeof raw.sprintId !== 'string' || !raw.sprintId) return null;
            // Only the fields below are ever read: any other (such as command
            // text someone wrote into the file) is ignored.
            return {
                member, repoKey, sprintId: raw.sprintId,
                pid: Number.isInteger(raw.pid) ? raw.pid : null,
                baseSha: typeof raw.baseSha === 'string' && SHA_RE.test(raw.baseSha) ? raw.baseSha : null,
                writtenAt: typeof raw.writtenAt === 'string' ? raw.writtenAt : null,
            };
        } catch (err) {
            log(`[teardown] could not read the instance record ${file} (treated as none): ${err && err.message ? err.message : err}`);
            return null;
        }
    };
    return {
        path: fileOf,
        read(member, repoKey, sprintId) { return readFile(fileOf(member, repoKey, sprintId), member, repoKey); },
        /** Every record of this member and repository, of any sprint. */
        list(member, repoKey) {
            let names = [];
            try { names = fs.existsSync(dir) ? fs.readdirSync(dir) : []; } catch { names = []; }
            const prefix = prefixOf(member, repoKey);
            return names.filter((n) => n.startsWith(prefix) && n.endsWith('.json'))
                .map((n) => readFile(path.join(dir, n), member, repoKey)).filter(Boolean);
        },
        write(member, repoKey, rec) {
            const file = fileOf(member, repoKey, rec.sprintId);
            const body = {
                member, repoKey, sprintId: rec.sprintId, pid: rec.pid ?? null, baseSha: rec.baseSha ?? null,
                writtenAt: rec.writtenAt ?? new Date().toISOString(),
            };
            try {
                fs.mkdirSync(dir, { recursive: true });
                const tmp = `${file}.${process.pid}.tmp`;
                fs.writeFileSync(tmp, JSON.stringify(body, null, 2));
                fs.renameSync(tmp, file);
                return true;
            } catch (err) {
                log(`[teardown] WARNING: could not write the instance record ${file}: ${err && err.message ? err.message : err}. A crash before the next teardown leaves the instance unknown to the next sprint.`);
                return false;
            }
        },
        clear(member, repoKey, sprintId) {
            const file = fileOf(member, repoKey, sprintId);
            try { fs.rmSync(file, { force: true }); } catch (err) {
                log(`[teardown] WARNING: could not remove the instance record ${file}: ${err && err.message ? err.message : err}`);
            }
        },
    };
}


// -----------------------------------------------------------------------------
// deploy.md at a commit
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
    if (!SHA_RE.test(sha)) return fail(`origin/${baseBranch} did not resolve to a commit (${clip(rev && (rev.error || rev.output)) || 'no output'})`);
    return readDeployMdAt({ exec, member, sha, gitRefPath });
}

async function readDeployMdAt({ exec, member, sha, gitRefPath = (c) => c }) {
    const fail = (error) => ({ ok: false, sha, text: null, absent: false, error });
    const ls = await exec({ member, command: `git ls-tree --name-only ${sha} -- deploy.md`, label: 'Teardown: deploy.md at base' });
    if (!ls || !ls.ok) return fail(`could not list deploy.md at ${sha} (${clip(ls && (ls.error || ls.output))})`);
    if (String(ls.output || '').trim() === '') return { ok: true, sha, text: null, absent: true, error: null };
    const show = await exec({ member, command: gitRefPath(`git show ${sha}:deploy.md`), label: 'Teardown: read deploy.md at base' });
    if (!show || !show.ok) return fail(`could not read deploy.md at ${sha} (${clip(show && (show.error || show.output))})`);
    return { ok: true, sha, text: String(show.output || ''), absent: false, error: null };
}

/**
 * deploy.md at a recorded base commit, re-derived in the member's clone:
 * only a 40-hex sha that is an ancestor of origin/<base> (so text pushed to a
 * sprint branch can never be named), read by content address.
 */
export async function readRecordedDeployMd({ exec, member, sha, baseBranch, gitRefPath = (c) => c }) {
    if (!SHA_RE.test(String(sha || ''))) return { ok: false, text: null, error: 'no base commit in the record' };
    const anc = await exec({ member, command: `git merge-base --is-ancestor ${sha} origin/${baseBranch}`, label: 'Teardown: recorded base commit' });
    if (!anc || !anc.ok) return { ok: false, text: null, error: `${sha} is not on origin/${baseBranch} in this clone` };
    const read = await readDeployMdAt({ exec, member, sha, gitRefPath });
    if (!read.ok || read.absent) return { ok: false, text: null, error: read.error || `no deploy.md at ${sha}` };
    return { ok: true, text: read.text, error: null };
}

// -----------------------------------------------------------------------------
// The controller: every placement calls into this one object.
// -----------------------------------------------------------------------------

/**
 * @param {{
 *   sprintId: string,
 *   repoKey: string|null,                 // repoKeyOf(); null: no records kept or acted on
 *   base: { sha: string|null, sectionText: string|null },
 *   baseBranch: string,
 *   gitRefPath?: (cmd: string) => string,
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
    sprintId, repoKey = null, base, baseBranch = 'main', gitRefPath = (c) => c,
    exec, directExec = null, resolveTarget, records,
    log = () => {}, publish = () => {}, isStopped = () => false,
    pid = process.pid, isPidAlive = isEnginePidAlive,
}) {
    const sectionText = base && typeof base.sectionText === 'string' ? base.sectionText : null;
    const parsedBase = parseTeardownSection(sectionText);
    /** The base Teardown has commands and a Check for at least one shell. */
    const looksRunnable = sectionText !== null && teardownLooksRunnable(sectionText);
    /** Every teardown outcome this sprint, in order. */
    const events = [];
    /** Warnings that are no failed teardown (a member the Teardown cannot run on), by key. */
    const notes = new Map();
    /** member -> settled target; only real answers are kept (a failed lookup is retried). */
    const targets = new Map();
    /** members with a deploy of this sprint and no passed teardown since. */
    const pending = new Set();
    /** member -> whether a teardown was attempted after the last deploy dispatch. */
    const attemptedSinceDeploy = new Map();
    /** member -> the promise of a teardown running now. */
    const inFlight = new Map();
    /** records already reported as "could not be torn down" (reported once). */
    const reportedForeign = new Set();
    let primaryRunnable = false;

    function record(event) {
        events.push(event);
        try {
            publish({
                events: events.map((e) => ({ cycle: e.cycle, member: e.member, when: e.when, status: e.status, message: e.message, foreignSprintId: e.foreignSprintId || null })),
                warnings: warnings(),
            });
        } catch { /* the run state is best-effort */ }
    }

    function note(key, message) {
        if (notes.has(key)) return;
        notes.set(key, message);
        log(`[teardown] WARNING: ${message}`);
        try { publish({ events: events.map((e) => ({ cycle: e.cycle, member: e.member, when: e.when, status: e.status, message: e.message, foreignSprintId: e.foreignSprintId || null })), warnings: warnings() }); } catch { /* best-effort */ }
    }

    async function targetOf(member, deadline = null) {
        if (targets.has(member)) return targets.get(member);
        let t = null;
        try {
            const lookup = Promise.resolve().then(() => resolveTarget(member));
            if (deadline === null) {
                t = await lookup;
            } else {
                let timer;
                const left = Math.max(0, deadline - Date.now());
                t = await Promise.race([lookup, new Promise((r) => { timer = setTimeout(() => r(null), left); })]);
                clearTimeout(timer);
            }
        } catch { t = null; }
        if (t && String(t.os || '').trim()) targets.set(member, t);
        return t;
    }

    /** Whether this sprint's base Teardown runs on `member`, and why not. */
    async function fitOf(member, deadline = null) {
        const target = await targetOf(member, deadline);
        const kind = teardownShellOf(target);
        const sel = selectTeardown(parsedBase, kind);
        return { target, kind, sel, shell: describeShell(target, kind) };
    }

    function noteNotRunnableHere(member, fit) {
        const message = `${notRunnableReason(fit.sel.problem, member, fit.shell, fit.sel.issues)}; the engine does not tear down on ${member}` +
            (repoKey ? ` and keeps the instance record ${records.path(member, repoKey, sprintId)}` : '') + '.';
        note(`shell:${member}:${fit.shell}`, message);
        return message;
    }

    /** The member's shell now fits a block: a warning from a failed earlier lookup no longer holds. */
    function clearShellNotes(member) {
        for (const key of [...notes.keys()]) if (key.startsWith(`shell:${member}:`)) notes.delete(key);
    }

    function track(member, fn) {
        const promise = (async () => fn())();
        inFlight.set(member, promise);
        promise.finally(() => { if (inFlight.get(member) === promise) inFlight.delete(member); }).catch(() => {});
        return promise;
    }

    async function runOne({ member, text, when, cycle, foreignSprintId = null, deadline = null, target = null }) {
        // Picked once per run: a run inside the cycle keeps the workflow's
        // command(), which a stop cancels (atEnd then runs it again); only a
        // run that starts after the stop goes through the fleet client.
        const run = (isStopped() && directExec) ? directExec : exec;
        let r;
        try {
            r = await runTeardown({ sectionText: text, member, target, exec: run, log, deadline });
        } catch (err) {
            r = { status: 'failed', member, shell: describeShell(target, teardownShellOf(target)), reason: err && err.message ? err.message : String(err), commands: [], check: null, ran: true };
        }
        if (r.cancelled) {
            log(foreignSprintId
                ? `[teardown] the teardown of the instance sprint ${foreignSprintId} left on ${member} was cut short by the stop; its record is kept for the next sprint.`
                : `[teardown] the teardown on ${member} was cut short by the stop; it runs again before the end of the sprint is reported.`);
            return { cycle, member, when, status: 'interrupted', message: null, result: r, foreignSprintId, ran: true, interrupted: true };
        }
        if (r.status === 'not-runnable' || r.status === 'absent') {
            r = { ...r, status: 'failed', reason: r.reason || 'deploy.md has no Teardown', ran: false };
        }
        const message = r.ran === false
            ? `Teardown FAILED on ${member}: ${r.reason}; nothing was stopped, the instance may still be up.`
            : formatTeardownResult(r);
        const event = { cycle, member, when, status: r.status, message, result: r, foreignSprintId, ran: r.ran !== false };
        record(event);
        if (r.status === 'failed') log(`[teardown] WARNING: ${message}`);
        else log(`[teardown] ${message}`);
        return event;
    }

    /** This sprint's own deploy on `member`: always the in-memory base text. */
    function tearDownOwn({ member, when, cycle, deadline = null, keepRecord = false }) {
        return track(member, async () => {
            attemptedSinceDeploy.set(member, true);
            const fit = await fitOf(member, deadline);
            if (!fit.sel.runnable) {
                // No block for this member's shell, or the shell is unknown:
                // nothing runs, the record stays, the result carries the warning.
                const message = noteNotRunnableHere(member, fit);
                return { cycle, member, when, status: 'not-runnable', message, result: null, ran: false };
            }
            clearShellNotes(member);
            const ev = await runOne({ member, text: sectionText, when, cycle, deadline, target: fit.target });
            if (ev.status === 'verified' && keepRecord) {
                log(`[teardown] WARNING: the prompt on ${member} could not be shown to have ended, so it may still start an instance after this teardown; the instance record ${repoKey ? records.path(member, repoKey, sprintId) : '(none)'} is kept for the next sprint.`);
            } else if (ev.status === 'verified') {
                pending.delete(member);
                if (repoKey) records.clear(member, repoKey, sprintId);
            } else if (ev.interrupted) {
                attemptedSinceDeploy.set(member, false);
            }
            return ev;
        });
    }

    /** A record a gone sprint left: deploy.md re-read at its base commit; nothing else is ever run. */
    function tearDownForeign({ member, rec, when, cycle }) {
        return track(member, async () => {
            log(`[teardown] an instance recorded by sprint ${rec.sprintId} (base ${rec.baseSha || 'unknown'}) was found on ${member}; tearing it down first.`);
            const target = await targetOf(member);
            const run = (isStopped() && directExec) ? directExec : exec;
            const derived = await readRecordedDeployMd({ exec: run, member, sha: rec.baseSha, baseBranch, gitRefPath });
            let problem = null;
            let section = null;
            if (!derived.ok) {
                problem = 'base commit not available';
            } else {
                section = extractTeardownSection(derived.text);
                const sel = selectTeardown(parseTeardownSection(section), teardownShellOf(target));
                if (!sel.runnable) problem = `its Teardown is not runnable on this member (${describeShell(target, teardownShellOf(target))})`;
            }
            if (problem) {
                const message = `leftover instance from sprint ${rec.sprintId} on member ${member} could not be torn down: ${problem}.`;
                const event = { cycle, member, when, status: 'failed', message, result: null, foreignSprintId: rec.sprintId, ran: false };
                const key = `${member}\n${rec.sprintId}`;
                if (!reportedForeign.has(key)) {
                    reportedForeign.add(key);
                    record(event);
                    log(`[teardown] WARNING: ${message} (${derived.error || 'no runnable block'}) Nothing was run; the record ${records.path(member, repoKey, rec.sprintId)} is kept.`);
                }
                return event;
            }
            const ev = await runOne({ member, text: section, when, cycle, foreignSprintId: rec.sprintId, target });
            if (ev.status === 'verified') records.clear(member, repoKey, rec.sprintId);
            return ev;
        });
    }

    /**
     * Records of other sprints for this member and repository whose engine
     * is gone. A record whose engine still runs is left alone: it tears down
     * its own (a pid reused by another process keeps it until that ends).
     */
    function foreignRecords(member) {
        if (!repoKey) return [];
        // Another sprint's record, or one an earlier run of this same sprint
        // id left (a relaunch after a crash, when the id is the branch name).
        const all = records.list(member, repoKey).filter((r) => r.sprintId !== sprintId || (r.pid && r.pid !== pid));
        const live = all.filter((r) => r.pid && r.pid !== pid && isPidAlive(r.pid));
        for (const r of live) {
            log(`[teardown] ${member} has an instance record of sprint ${r.sprintId}, whose engine (pid ${r.pid}) is still running; it is left alone.`);
        }
        return all.filter((r) => !live.includes(r));
    }

    async function waitInFlight(member, deadline) {
        const p = inFlight.get(member);
        if (!p) return;
        if (deadline === null) { await p.catch(() => {}); return; }
        const left = deadline - Date.now();
        if (left <= 0) return;
        let timer;
        await Promise.race([p.catch(() => {}), new Promise((r) => { timer = setTimeout(r, left); })]);
        clearTimeout(timer);
    }

    function warnings() {
        // Failed teardowns (including "nothing could be run") and members the
        // Teardown cannot run on. A prose Teardown is reported in the log and
        // the run state only: such a target ends as it did before.
        return [...notes.values(), ...events.filter((e) => e.status === 'failed').map((e) => e.message)];
    }

    return {
        /** Whether the engine tears down on the deployer member (set by prepare(), refreshed by beforeDeploy()). */
        get baseRunnable() { return primaryRunnable; },
        hasTeardown: sectionText !== null,
        events: () => events.slice(),
        recordPath: (member) => (repoKey ? records.path(member, repoKey, sprintId) : null),

        /**
         * Sprint start, for the deployer member: settles its shell and decides
         * whether the engine tears down there. A Teardown with commands that
         * has no block for that shell, or a shell that cannot be resolved, is
         * a loud warning, and the roles keep their own teardown wording.
         */
        async prepare(member) {
            if (sectionText !== null && !looksRunnable) {
                const why = teardownProblem(sectionText) || TEARDOWN_NOT_RUNNABLE;
                log(`[teardown] WARNING: deploy.md's Teardown on the base branch is not run: ${why}.`);
                record({ cycle: 0, member, when: 'sprint start', status: 'not-runnable', message: `${why}.`, result: null });
                primaryRunnable = false;
                return false;
            }
            if (!looksRunnable) { primaryRunnable = false; return false; }
            const fit = await fitOf(member);
            primaryRunnable = fit.sel.runnable;
            if (!primaryRunnable) noteNotRunnableHere(member, fit);
            if (primaryRunnable && !repoKey) {
                log(`[teardown] WARNING: the repository of ${member} could not be read, so no instance record is kept this sprint; a crash would leave an instance the next sprint does not know about.`);
            }
            return primaryRunnable;
        },

        /** Sprint start: records gone sprints of this repository left (crash) are torn down first. */
        async recoverLeftover({ member }) {
            const out = [];
            for (const rec of foreignRecords(member)) {
                out.push(await tearDownForeign({ member, rec, when: 'sprint start (left by an earlier sprint)', cycle: 0 }));
            }
            return out;
        },

        /**
         * Before a deploy dispatch: tears down this sprint's unverified deploy
         * and records gone sprints of this repository left. A teardown that ran
         * and failed blocks this deploy -- only where the engine tears down for
         * this target; nothing ever blocks a target it does not tear down for.
         * Then records this deploy (kept until a teardown passes).
         * @returns {Promise<{ proceed: boolean, reason: string|null, event: object|null, engineTeardown: boolean }>}
         */
        async beforeDeploy({ member, cycle }) {
            let event = null;
            const fit = looksRunnable ? await fitOf(member) : null;
            const runnableHere = !!(fit && fit.sel.runnable);
            primaryRunnable = runnableHere;
            if (fit && !runnableHere) noteNotRunnableHere(member, fit);
            if (runnableHere) clearShellNotes(member);
            const steps = [];
            if (pending.has(member) && runnableHere) steps.push({ own: true });
            for (const rec of foreignRecords(member)) steps.push({ own: false, rec });
            for (const step of steps) {
                event = step.own
                    ? await tearDownOwn({ member, when: 'before deploy', cycle })
                    : await tearDownForeign({ member, rec: step.rec, when: 'before deploy', cycle });
                if (event.status === 'failed' && event.ran && runnableHere) {
                    const file = repoKey ? records.path(member, repoKey, step.own ? sprintId : step.rec.sprintId) : null;
                    return {
                        proceed: false,
                        event,
                        engineTeardown: runnableHere,
                        reason: `deploy not started: the teardown before it failed again on ${member}, so the old instance may still be up -- ${event.message} ` +
                            `Fix the Teardown or stop the instance${file ? `, then remove ${file}` : ''}.`,
                    };
                }
            }
            if (looksRunnable) {
                pending.add(member);
                attemptedSinceDeploy.set(member, false);
                if (repoKey) records.write(member, repoKey, { sprintId, pid, baseSha: base.sha || null });
            }
            return { proceed: true, reason: null, event, engineTeardown: runnableHere };
        },

        /** After deploy (+ integration test) or a failed deploy. */
        async afterDeploy({ member, cycle, when = 'after integration test' }) {
            if (!pending.has(member)) return null;
            return tearDownOwn({ member, when, cycle });
        },

        /**
         * Sprint end (normal end, abort, stop): every member whose deploy of
         * this sprint has no teardown yet -- including one a stop cut short.
         * A teardown still running is waited for first. `deadline` bounds the
         * whole call (stop time limits).
         */
        async atEnd({ members, cycle = null, deadline = null, when = 'sprint end', keepRecords = new Set() }) {
            const out = [];
            for (const member of members) {
                await waitInFlight(member, deadline);
                if (!pending.has(member) || attemptedSinceDeploy.get(member) !== false) continue;
                if (deadline !== null && Date.now() >= deadline) {
                    const file = repoKey ? records.path(member, repoKey, sprintId) : null;
                    log(`[teardown] WARNING: no time left to run the teardown on ${member} at the end of the sprint${file ? `; the instance record ${file} stays for the next sprint` : ''}.`);
                    continue;
                }
                const ev = await tearDownOwn({ member, when, cycle, deadline, keepRecord: keepRecords.has(member) });
                if (ev.interrupted && deadline === null) {
                    // The sprint's own end (before the Final Review) was cut by
                    // a stop: still pending, the stopped end runs it again.
                    out.push(ev);
                    continue;
                }
                if (ev.interrupted) {
                    // A stop during the stopped end itself: nothing more is started.
                    const failed = { ...ev, status: 'failed', message: `Teardown FAILED on ${member}: the sprint was stopped during the teardown; the instance may still be up.`, interrupted: false };
                    record(failed);
                    out.push(failed);
                    continue;
                }
                out.push(ev);
            }
            return out;
        },

        /** Warnings for the end result. */
        warnings,
    };
}
