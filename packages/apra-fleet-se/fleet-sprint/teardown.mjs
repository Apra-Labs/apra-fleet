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
//      nothing the parser does not fully understand is executed. The same
//      holds for a line that is only part of a command (a continuation, an
//      open quote or block), for a Check line in any other form, and for two
//      Check lines for the same shell.
//   3. {{sprintId}} in a command or Check line stands for the sprint's own id
//      (for an instance an earlier sprint left: that sprint's id).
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
// doer cannot change WHICH command lines the engine runs. The files those
// lines call (e.g. scripts/server.mjs) do come from the member's checkout,
// which is the sprint branch: a doer's edit to such a script does run.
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
// the base branch). When that old text fails or cannot run on the member, this
// sprint's own frozen text is tried once, so a Teardown fixed on the base
// branch also clears what the broken one left. Every run has its own record
// file, so a relaunch never overwrites what a crashed run left. Records of
// another repository are never touched.
//
// TWO TEXTS PER RESULT. `message` (log, run state, sprint result) may hold
// command output and local paths; `publicMessage` never does, and is the only
// one that may reach a prompt, the verdict notes or the pull request.
//
// The only command() call of this module is in makeCommandExec: every member
// command goes through the injected `exec` (that one, or makeDirectExec).
// =============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { ApraFleet, commandFailureOf } from '@apralabs/apra-fleet-client';
import { getFleetDataDir } from '@apralabs/apra-fleet-client/server-resolution';
import { redactCommandSecrets } from './vcs-providers/index.mjs';
import { normalizeRemoteUrl, remoteAddressLine } from './beads-identity.mjs';
import { isEngineProcessAlive } from './sprint-lock.mjs';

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

/** Stands for the sprint's id in a Teardown command or Check line. */
export const SPRINT_ID_TOKEN = '{{sprintId}}';
/** Other spellings of that placeholder: run literally they would name no instance, so they are an issue. */
const SPRINT_ID_MISSPELT = /\{\{\s*sprint[-_ ]?id\s*\}\}|<(?:your[-_])?sprint[-_]?id>/i;
/** An id that is one plain word in every shell. Ids come from the launch or from a record file anyone can edit. */
const SPRINT_ID_SAFE = /^[A-Za-z0-9](?!.*\.\.)[A-Za-z0-9._/-]*$/;

/** Most teardown warnings a pull request lists, and the length of each. */
const PUBLIC_WARNINGS_MAX = 5;
const PUBLIC_WARNING_CHARS = 300;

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
 *   comment that is never closed makes the section not runnable, and so does
 *   a comment marker in inline code.
 * - Text of another section never runs: a line that reads as a level-1 or
 *   level-2 heading but does not end the section (inside a comment, `##` in a
 *   code fence, or no space after the `#`) makes the section not runnable, and
 *   so do code fences anywhere in deploy.md that do not pair up.
 * - A Check line is read only at the top level (0-3 spaces, an optional
 *   `-`/`*`/`+` bullet). A Check line that is quoted, indented as code, in a
 *   numbered list or inside a fence makes the section not runnable, and so
 *   does a Check line turned into a setext heading by a `---` under it.
 *   Its only forms are `cmd` and `cmd` prints `text`.
 * - Each line of a block must be one complete command (incompleteCommand()).
 * - The section ends at the next level-1 or level-2 heading, ATX (`#`, `##`)
 *   or setext (a text line underlined with `===` or `---`). A second Teardown
 *   heading anywhere in deploy.md makes the section not runnable, and so does
 *   a `---` right under a list item or quote (a rule, not a heading), and a
 *   deploy.md whose only Teardown heading is inside a code fence.
 * Every such issue names the line; a section with an issue runs nothing.
 */

/** A line that starts a fence once its indent, quote markers and list markers are removed. */
const FENCE_LIKE = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t>]+)*(`{3,}|~{3,})/;
/** Indent, quote markers and list markers in front of a line's content. */
const BLOCK_PREFIX = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t>]+)*/;
/** Inline code on one line; the backtick that opens it is not escaped. */
const CODE_SPAN = /(?<![\\\x60])(\x60+)(?!\x60)(.*?[^\x60])\1(?!\x60)/g;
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
 * a comment across lines; `state.line` is the index it opened on. A marker in
 * inline code opens no comment and stays in the text.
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
            const i = rest.replace(CODE_SPAN, (span) => 'x'.repeat(span.length)).indexOf('<!--');
            if (i < 0) return out + rest;
            out += rest.slice(0, i);
            rest = rest.slice(i + 4);
            state.open = true;
            state.line = index;
        }
    }
    return out;
}

/** A heading title that means Teardown but is not that one word: `Teardown (notes)`, `4. Tear down`, `Stop / teardown`. */
const TEARDOWN_LIKE = /^[^A-Za-z]*(?:the\s+|stop\s*(?:\/|&|and)\s*)?tear[- ]?down\b/i;

function isTeardownTitle(text) {
    return String(text || '').trim().toLowerCase() === TEARDOWN_HEADING.toLowerCase();
}

/**
 * Classifies deploy.md lines for finding headings: each line is
 * 'blank', 'fence' (an open, body or close line), 'comment' (all comment),
 * 'atx' (with level and text) or 'text'. `unpaired` on the result is the
 * index of a fence that is never closed, or that another fence with a language
 * follows before it is closed; -1 when all pair up.
 */
function classifyLines(lines) {
    const out = [];
    out.unpaired = -1;
    let fence = null;
    let fenceLine = -1;
    const comment = { open: false, line: -1 };
    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        if (fence) {
            const inner = fenceOpenOf(raw);
            if (closesFence(raw, fence)) fence = null;
            else if (out.unpaired < 0 && inner && inner.marker.startsWith(fence.marker)) out.unpaired = fenceLine;
            out.push({ kind: 'fence', raw, commentOpen: false, fenceLine });
            continue;
        }
        const had = comment.open || raw.includes('<!--');
        const text = stripComments(raw, comment, i);
        const commentOpen = comment.open;
        if (!text.trim()) { out.push({ kind: had && raw.trim() ? 'comment' : 'blank', raw, commentOpen, commentLine: comment.line }); continue; }
        const open = fenceOpenOf(text);
        if (open) { fence = open; fenceLine = i; out.push({ kind: 'fence', raw, commentOpen, fenceLine }); continue; }
        const atx = text.match(ATX);
        if (atx) { out.push({ kind: 'atx', level: atx[1].length, title: atx[2] || '', raw, commentOpen }); continue; }
        out.push({ kind: 'text', text, raw, commentOpen });
    }
    if (fence && out.unpaired < 0) out.unpaired = fenceLine;
    return out;
}

/** A line that starts a list item or a quote. */
const LIST_OR_QUOTE = /^ {0,3}(?:>|(?:[-*+]|\d{1,9}[.)])[ \t])/;

/**
 * The setext level an underline at `i` gives the line above it, or 0. Under a
 * list item or a quote (or its further lines) it is a rule, not a heading.
 */
function setextLevelAt(cls, i) {
    if (i < 1 || i >= cls.length || cls[i].kind !== 'text') return 0;
    const m = cls[i].text.match(UNDERLINE);
    if (!m) return 0;
    const prev = cls[i - 1];
    if (prev.kind !== 'text' || BREAK_LIKE.test(prev.text)) return 0;
    for (let j = i - 1; j >= 0 && cls[j].kind === 'text'; j--) if (LIST_OR_QUOTE.test(cls[j].text)) return 0;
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
 * line, which parseTeardownSection() reports as an issue; so is the only
 * Teardown heading when it is inside a code fence or a comment that opens in
 * the middle of a line or never closes, a heading that only looks like it
 * (another level, more words) when there is no other, and so are code fences in deploy.md
 * that do not pair up. A comment left open
 * on the heading line is carried into the body (`<!--` before its first
 * line), and a setext heading whose text is a Check line stays in the body,
 * where it is an issue too.
 * @param {string} deployMd
 * @returns {string|null}
 */
export function extractTeardownSection(deployMd) {
    const lines = String(deployMd ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
    const cls = classifyLines(lines);
    let start = -1;
    for (let i = 0; i < cls.length && start < 0; i++) start = teardownStartAt(cls, i);
    if (start < 0) {
        // Never "no Teardown" for a heading someone wrote: a fence opened in a
        // form this parser does not follow (on a list item line) can swallow it.
        // So can a comment nobody meant; one written as a block of its own is
        // a Teardown somebody turned off.
        const meant = (c) => /^ {0,3}<!--/.test(lines[c.commentLine]) && !cls[cls.length - 1].commentOpen;
        const hidden = cls.find((c) => (c.kind === 'fence' || (c.kind === 'comment' && !meant(c))) && isTeardownTitle((c.raw.match(/^##[ \t]+(.*)$/) || [])[1]));
        // Nor for a heading of another level or with more words in it.
        const near = cls.findIndex((c, i) => TEARDOWN_LIKE.test(c.kind === 'atx' ? c.title
            : c.kind !== 'text' ? '' : setextLevelAt(cls, i + 1) > 0 ? c.text : (c.text.match(/^ {0,3}#{1,6}([^# \t].*)$/) || [])[1] || ''));
        if (!hidden && near >= 0) return `## ${TEARDOWN_HEADING} (deploy.md line ${near + 1} reads ${clipLine(lines[near])})`;
        if (!hidden) return null;
        return `## ${TEARDOWN_HEADING} (inside the ${hidden.kind === 'fence' ? 'code fence' : 'HTML comment'} that deploy.md line ${(hidden.kind === 'fence' ? hidden.fenceLine : hidden.commentLine) + 1} opens)`;
    }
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
    if (cls.unpaired >= 0) out.push(`## ${TEARDOWN_HEADING} (code fence without its own end, deploy.md line ${cls.unpaired + 1})`);
    for (let k = end; k < cls.length; k++) {
        if (teardownStartAt(cls, k) >= 0) { out.push(`## ${TEARDOWN_HEADING} (a second Teardown heading, deploy.md line ${k + 1})`); break; }
    }
    return out.join('\n');
}

/** Whether the raw line `i` reads as a level-1 or level-2 heading, whatever is around it. */
function headingLike(lines, i) {
    const atx = lines[i].match(ATX);
    if (atx) return atx[1].length <= 2;
    return UNDERLINE.test(lines[i]) && i > 0 && !!lines[i - 1].trim() && !BREAK_LIKE.test(lines[i - 1]) && !lines[i - 1].includes('<!--');
}

/** A line that reads as a Check line once its indent, quote and list markers are removed. */
function checkLike(text) {
    return parseCheckLine(String(text).replace(BLOCK_PREFIX, '')) !== null;
}

/**
 * Whether deploy.md has a Check line anywhere. Only a project that writes its
 * Teardown for the engine has one, so only there is a Teardown the engine
 * does not run a warning in the sprint result.
 */
export function hasCheckLine(deployMd) {
    return String(deployMd ?? '').split(/\r\n?|\n/).some(checkLike);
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
            if (/^ {0,3}##[ \t]+\S/.test(raw)) { issues.push(`${at(i, raw)} is a level-2 heading inside a code fence; close the fence before it, or start a comment with one #`); continue; }
            const line = raw.trim();
            if (!line || line.startsWith('#')) continue;
            const why = fence.block.shell === 'other' ? null : incompleteCommand(line, fence.block.shell);
            if (why) issues.push(`${at(i, raw)} is not one complete command: ${why}; each line runs on its own`);
            fence.block.commands.push(line);
            continue;
        }
        const had = comment.open || raw.includes('<!--');
        if (comment.open && headingLike(lines, i)) issues.push(`${at(i, raw)} is a heading inside the HTML comment that opens on ${at(comment.line, lines[comment.line])}`);
        const text = stripComments(raw, comment, i);
        const afterText = prevText;
        prevText = false;
        if (!text.trim()) continue;
        if (text.includes('<!--')) {
            issues.push(`${at(i, raw)} has an HTML comment marker in inline code; write the Teardown without it`);
            continue;
        }
        if (/^ {0,3}#{1,2}[^# \t]/.test(text)) {
            issues.push(`${at(i, raw)} looks like a heading without a space after the #`);
            continue;
        }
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
            const hidden = String(atx[2] || '').match(/\(inside the (code fence|HTML comment) that (deploy\.md line \d+) opens\)$/);
            const unpaired = String(atx[2] || '').match(/\(code fence without its own end, (deploy\.md line \d+)\)$/);
            const near = String(atx[2] || '').match(/\((deploy\.md line \d+) reads (.*)\)$/);
            if (near) issues.push(`${near[1]} ("${near[2]}") is not read as the Teardown heading; write it as a level-2 heading with only the word ${TEARDOWN_HEADING}`);
            else if (hidden) issues.push(`the only Teardown heading is inside the ${hidden[1]} that ${hidden[2]} opens; write and close that ${hidden[1] === 'code fence' ? 'fence' : 'comment'} at the start of a line`);
            else if (unpaired) issues.push(`the code fence that ${unpaired[1]} opens has no end of its own, so where the Teardown ends is not certain; close every fence`);
            else issues.push(isTeardownTitle(String(atx[2] || '').replace(/\s*\(a second Teardown heading.*$/, ''))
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
    for (const [shell, label] of [['any', 'Check:'], ['posix', 'Check (sh):'], ['powershell', 'Check (powershell):']]) {
        if (checks.filter((c) => c.shell === shell).length > 1) issues.push(`there is more than one "${label}" line; write one, with a command that checks everything the Teardown stops`);
    }
    return { present: true, blocks, checks, issues };
}

/**
 * One command line with its quoted text and escaped characters replaced by
 * `x` and its trailing comment cut, so that what is left is shell syntax.
 * `open` says why the line does not end where a command ends, or null.
 */
function shellSyntaxOf(line, shell) {
    const ps = shell === 'powershell';
    const escape = ps ? '`' : '\\';
    let quote = null;
    let ticks = 0;
    let text = '';
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (quote === "'") {
            if (c === "'") quote = null; else text += 'x';
            continue;
        }
        if (c === escape) {
            if (i === line.length - 1) return { text, open: `it ends in ${ps ? 'a backtick' : 'a backslash'}, which continues it on the next line` };
            text += 'x';
            i++;
            continue;
        }
        if (!ps && c === '`') ticks++;
        if (quote) {
            if (c === quote) quote = null; else text += 'x';
            continue;
        }
        if (c === '"' || c === "'") { quote = c; text += 'x'; continue; }
        if (c === '#' && line[i - 1] === '<') return { text, open: 'it opens a block comment (<#)' };
        if (c === '#' && /[\s;]/.test(line[i - 1] || ' ')) break;
        text += c;
    }
    if (quote) return { text, open: `a ${quote} quote is not closed` };
    if (ticks % 2 === 1) return { text, open: 'a backtick is not closed' };
    return { text: text.trim(), open: null };
}

/** Words after which a sh command starts again. */
const SH_LEAD = new Set(['if', 'elif', 'then', 'else', 'while', 'until', 'do', '!', 'time']);
const SH_WORDS = new Set(['for', 'select', 'case', 'fi', 'done', 'esac']);

/** Whether the sh block words of a line (if/then/fi, for/do/done, case/esac) all belong together. */
function shBlocksComplete(text) {
    const n = {};
    const count = (w) => n[w] || 0;
    for (const part of text.split(/[;|&(){}`]+/)) {
        for (const w of part.trim().split(/\s+/)) {
            if (SH_LEAD.has(w) || SH_WORDS.has(w)) n[w] = count(w) + 1;
            if (!SH_LEAD.has(w)) break;
        }
    }
    const loops = count('for') + count('select') + count('while') + count('until');
    return count('if') === count('fi') && count('then') === count('if') + count('elif') && (count('if') > 0 || count('else') === 0)
        && loops === count('done') && loops === count('do') && count('case') === count('esac');
}

/**
 * Why a line is not one complete command, or null when it is. Every line runs
 * as its own command, so a piece of a longer one would run without its
 * arguments or its condition. An untagged block is read by the sh rules.
 * @param {string} line
 * @param {string} shell 'posix', 'powershell' or 'any'
 * @returns {string|null}
 */
export function incompleteCommand(line, shell) {
    if (SPRINT_ID_MISSPELT.test(String(line).split(SPRINT_ID_TOKEN).join(''))) return `the sprint id is written ${SPRINT_ID_TOKEN}`;
    const { text, open } = shellSyntaxOf(String(line).trim(), shell);
    if (open) return open;
    if (/(?:\||&&)$/.test(text)) return 'it ends in an operator that continues it on the next line';
    if (/^(?:\||&&|;)/.test(text)) return 'it starts with an operator that continues the line before it';
    let depth = 0;
    for (const c of text) {
        if (c === '(' || c === '{') depth++;
        if ((c === ')' || c === '}') && --depth < 0) break;
    }
    if (depth !== 0) return 'its brackets or braces are not closed on the same line';
    if (shell === 'powershell') {
        const word = (text.match(/^[A-Za-z]+/) || [''])[0].toLowerCase();
        if (['else', 'elseif', 'catch', 'finally', 'until'].includes(word)) return `it starts with ${word}, which belongs to the line before it`;
        if (['if', 'for', 'foreach', 'while', 'switch', 'do', 'try', 'function', 'filter'].includes(word) && !text.includes('{')) return `its ${word} block is not on the same line`;
        return null;
    }
    if (/(?:^|[^<])<<(?!<)/.test(text)) return 'it opens a here-document';
    return shBlocksComplete(text) ? null : 'it holds only part of an if, a loop or a case';
}

/**
 * One `Check:` line, or null when the line is no Check line. `Check (sh):` /
 * `Check (powershell):` applies to that shell only; bold or italic markers
 * around the label (`**Check:**`) are allowed. After the label only two forms
 * are understood: the command in backticks, and that followed by prints and
 * the expected text in backticks. Any other line (also "does not print")
 * comes back as `{ problem }` and makes the Teardown not runnable.
 * @param {string} raw
 */
export function parseCheckLine(raw) {
    const m = String(raw).match(/^ {0,3}(?:[-*+]\s+)?[*_]*Check(?:\s*\(([^()]*)\))?[*_]*\s*:[*_]*\s*(.*?)\s*$/i);
    if (!m) return null;
    const line = `the Check line "${clipLine(raw)}"`;
    const shell = shellOfTag(m[1]);
    if (shell === 'other') return { problem: `${line} names a shell that is not known; write Check (sh): or Check (powershell):` };
    const rest = m[2];
    // Prose ("Check: make sure nothing runs") is never run as a command.
    if (!/^`+[^`]*[^`\s]/.test(rest)) return { problem: `${line} has no command in backticks` };
    if (rest.includes('``')) return { problem: `${line} has two or more backticks in a row; put a command that needs backticks in a script` };
    const form = rest.match(/^`([^`]+)`(?:\s+prints\s+`([^`]*[^`\s][^`]*)`)?\s*[.;]?$/i);
    if (!form) {
        return { problem: (rest.match(/`/g) || []).length <= 2
            ? `${line} has text after the command but no expected text in backticks`
            : `${line} is not understood: after the command write nothing, or prints and the expected text in backticks` };
    }
    const command = form[1].trim();
    const why = incompleteCommand(command, shell);
    if (why) return { problem: `the command of ${line} is not one complete command: ${why}` };
    return { shell, command, expect: form[2] ? form[2].trim() : null };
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
    if (teardownLooksRunnable(sectionText)) return null;
    const blocks = parsed.blocks.filter((b) => b.commands.length > 0);
    if (blocks.length === 0 || parsed.checks.length === 0) return TEARDOWN_NOT_RUNNABLE;
    const unknown = [...new Set(blocks.filter((b) => b.shell === 'other').map((b) => b.tag))];
    return unknown.length > 0
        ? `teardown is not runnable: the engine runs only blocks tagged sh or powershell, or with no tag, not ${unknown.join(', ')}`
        : 'teardown is not runnable: no command block has a Check line for the same shell';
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
 * A Check line for that shell replaces the plain one.
 * @param {'posix'|'powershell'|null} kind
 * @param {string|null} [sprintId] fills {{sprintId}}; left out, the commands
 *   are only looked at (launch check) and keep the placeholder
 * @returns {{ runnable: boolean, commands: string[], check: object|null, problem: string|null }}
 */
export function selectTeardown(parsed, kind, sprintId = undefined) {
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
    if (sprintId === undefined) return { runnable: true, commands, check, problem: null };
    const usesId = [...commands, check.command, check.expect || ''].some((t) => t.includes(SPRINT_ID_TOKEN));
    if (usesId && !SPRINT_ID_SAFE.test(String(sprintId ?? ''))) return { runnable: false, commands: [], check: null, problem: 'sprint-id' };
    const fill = (t) => t.split(SPRINT_ID_TOKEN).join(String(sprintId));
    return { runnable: true, commands: commands.map(fill), check: { ...check, command: fill(check.command), expect: check.expect === null ? null : fill(check.expect) }, problem: null };
}

/** Whether a Teardown text can run in at least one shell (decides if a record is written). */
export function teardownLooksRunnable(sectionText) {
    const parsed = parseTeardownSection(sectionText);
    return ['posix', 'powershell'].some((k) => selectTeardown(parsed, k).runnable);
}

function quoted(text) {
    return "'" + text + "'";
}

/** Most characters handed to the redaction at once. */
const REDACT_MAX = 8000;

function clip(text) {
    const s = redactCommandSecrets(String(text ?? '').slice(0, REDACT_MAX)).replace(/\s+$/, '');
    return s.length > OUTPUT_MAX ? `${s.slice(0, OUTPUT_MAX)}...(cut)` : s;
}

/** The same for command output: its start (the exit code) and its end, where the error is. */
function clipOutput(text) {
    const raw = String(text ?? '').trimEnd();
    const head = redactCommandSecrets(raw.slice(0, REDACT_MAX));
    if (raw.length <= REDACT_MAX && head.length <= OUTPUT_MAX) return head;
    const tail = raw.length <= REDACT_MAX ? head : redactCommandSecrets(raw.slice(-REDACT_MAX));
    return `${head.slice(0, 100)}...(cut)...${tail.slice(100 - OUTPUT_MAX)}`;
}

/**
 * Runs a Teardown text on one member.
 *
 * @param {{
 *   sectionText: string|null,
 *   member: string,
 *   target: { os?: string, shell?: string }|null,
 *   sprintId?: string|null,   // fills {{sprintId}}
 *   exec: (opts: { member: string, command: string, label: string }) => Promise<{ ok: boolean, output?: string, error?: string|null }>,
 *   log?: Function,
 *   deadline?: number,
 * }} opts
 * @returns {Promise<{ status: 'verified'|'failed'|'not-runnable'|'absent', member: string, shell: string,
 *   reason: string|null, commands: Array<{ command: string, ok: boolean, output: string }>,
 *   check: { command: string, expect: string|null, ok: boolean, output: string }|null }>}
 */
export async function runTeardown({ sectionText, member, target, sprintId = null, exec, log = () => {}, deadline = null }) {
    const kind = teardownShellOf(target);
    const shell = describeShell(target, kind);
    const base = { member, shell, commands: [], check: null };
    const parsed = parseTeardownSection(sectionText);
    const sel = selectTeardown(parsed, kind, sprintId);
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
        const entry = { command: clip(command), ok: !!(res && res.ok), output: clipOutput(res && res.ok ? res.output : (res && (res.error || res.output))) };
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
        check = { command: clip(sel.check.command), expect: sel.check.expect, ok, output: clipOutput(ranToExit && stdout && (ok || res.ok) ? stdout : (res && (res.error || res.output))) };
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
    if (problem === 'sprint-id') return `teardown is not runnable: the sprint id has characters that are not safe in a command, so ${SPRINT_ID_TOKEN} cannot be filled in`;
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

/**
 * The same without any command output or local path: the only form that may
 * reach a prompt, the verdict notes or a pull request.
 * @param {Awaited<ReturnType<typeof runTeardown>>} r
 */
export function formatTeardownPublic(r) {
    if (!r || r.status !== 'failed') return formatTeardownResult(r);
    return `Teardown FAILED on ${r.member}: ${r.publicReason || r.reason}; the instance may still be up (the output is in the sprint log).`;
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
            // A server without a structured exit code: command() hands back the raw text.
            const code = Number((/^Exit code: (-?\d+)(?:\r?\n|$)/.exec(text) || [])[1] || 0);
            if (code !== 0) return { ok: false, output: stdoutOfText(text), exitCode: code, error: `Exit code ${code}: ${text}` };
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
        const prefix = /^Exit code: (-?\d+)(?:\r?\n|$)/.exec(text);
        const exitCode = sc && typeof sc.exitCode === 'number' ? sc.exitCode : prefix ? Number(prefix[1]) : null;
        // A reply without an exit code (e.g. "Member ... not found.") ran nothing.
        if (exitCode === null) return { ok: false, output: '', exitCode: null, error: text || 'the reply has no exit code' };
        const stdout = sc && typeof sc.stdout === 'string' ? sc.stdout : stdoutOfText(text);
        if (exitCode !== 0) return { ok: false, output: stdout, exitCode, error: `Exit code ${exitCode}: ${text}` };
        return { ok: true, output: stdout, exitCode: 0, error: null };
    };
}

// -----------------------------------------------------------------------------
// Target repository key
// -----------------------------------------------------------------------------

/**
 * The repository key records are tied to: the normalized origin address of
 * the member's clone, or null when the answer is no address (then no record
 * is kept or acted on). A `host:path` address without a user (often an alias
 * in the member's ssh config) and an absolute path are kept as written: they
 * name a repository on this member only, and may differ in case alone. Both
 * count only as the whole answer, so a line a shell profile prints is no key.
 * A relative path names no certain repository.
 * @param {string} getUrlOutput the output of `git remote get-url origin`
 */
export function repoKeyOf(getUrlOutput) {
    const line = remoteAddressLine(getUrlOutput);
    const local = /^file:\/\/\S/i.test(line) || /^(?:[\\/]|[A-Za-z]:[\\/])/.test(line) || /^[\w.-]{2,}:(?!\/\/)\S+$/.test(line);
    if (local) return String(getUrlOutput).trim() === line ? `as written: ${line}` : null;
    if (!/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(line) && !/^[\w.-]+@[\w.-]+:\S+$/.test(line)) return null;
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
 * sprint + run (`run` is a token of one engine run, so a relaunch under the
 * same sprint id, or a second run of the same branch, has its own file). A record holds no command text. Never throws: a record that
 * cannot be read or does not validate counts as none (and is logged).
 * @param {{ dir?: string, log?: Function }} [opts]
 */
export function createInstanceRecords({ dir = defaultInstanceRecordDir(), log = () => {} } = {}) {
    const safeOf = (v, n) => String(v).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, n);
    const h = (v, n) => createHash('sha1').update(String(v)).digest('hex').slice(0, n);
    const prefixOf = (member, repoKey) => `${safeOf(member, 40)}-${h(member, 8)}--${h(repoKey, 10)}--`;
    const fileOf = (member, repoKey, sprintId, run = null) => path.join(dir, `${prefixOf(member, repoKey)}${safeOf(sprintId, 60)}-${h(sprintId, 6)}${run ? `-${safeOf(run, 24)}` : ''}.json`);
    const readFile = (file, member, repoKey) => {
        try {
            if (!fs.existsSync(file)) return null;
            const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (!raw || typeof raw !== 'object' || raw.member !== member || raw.repoKey !== repoKey || typeof raw.sprintId !== 'string' || !raw.sprintId) return null;
            // Only the fields below are ever read: any other (such as command
            // text someone wrote into the file) is ignored.
            return {
                member, repoKey, sprintId: raw.sprintId, file,
                run: typeof raw.run === 'string' ? raw.run : null,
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
        /** The first record of that sprint, of any run. */
        read(member, repoKey, sprintId) { return this.list(member, repoKey).find((r) => r.sprintId === sprintId) || null; },
        /** Every record of this member and repository, of any sprint. */
        list(member, repoKey) {
            let names = [];
            try { names = fs.existsSync(dir) ? fs.readdirSync(dir) : []; } catch { names = []; }
            const prefix = prefixOf(member, repoKey);
            return names.filter((n) => n.startsWith(prefix) && n.endsWith('.json'))
                .map((n) => readFile(path.join(dir, n), member, repoKey)).filter(Boolean);
        },
        write(member, repoKey, rec) {
            const file = fileOf(member, repoKey, rec.sprintId, rec.run);
            const body = {
                member, repoKey, sprintId: rec.sprintId, run: rec.run ?? null, pid: rec.pid ?? null, baseSha: rec.baseSha ?? null,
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
        clear(file) {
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
    if (!SHA_RE.test(sha)) return fail(`origin/${baseBranch} did not resolve to a commit (${clipOutput(rev && (rev.error || rev.output)) || 'no output'})`);
    return readDeployMdAt({ exec, member, sha, gitRefPath });
}

/** What a failed call says about itself: cut by a stop, or never answered (worth another try). */
function unanswered(res) {
    return { cancelled: !!(res && res.cancelled), transient: !(res && typeof res.exitCode === 'number') };
}

async function readDeployMdAt({ exec, member, sha, gitRefPath = (c) => c }) {
    const fail = (error, res) => ({ ok: false, sha, text: null, absent: false, error, ...unanswered(res) });
    const ls = await exec({ member, command: `git ls-tree --name-only ${sha} -- deploy.md`, label: 'Teardown: deploy.md at base' });
    if (!ls || !ls.ok) return fail(`could not list deploy.md at ${sha} (${clipOutput(ls && (ls.error || ls.output))})`, ls);
    if (String(ls.output || '').trim() === '') return { ok: true, sha, text: null, absent: true, error: null };
    const show = await exec({ member, command: gitRefPath(`git show ${sha}:deploy.md`), label: 'Teardown: read deploy.md at base' });
    if (!show || !show.ok) return fail(`could not read deploy.md at ${sha} (${clipOutput(show && (show.error || show.output))})`, show);
    return { ok: true, sha, text: String(show.output || ''), absent: false, error: null };
}

/**
 * deploy.md at a recorded base commit, re-derived in the member's clone:
 * only a 40-hex sha that is an ancestor of origin/<base> (so text pushed to a
 * sprint branch can never be named), read by content address. A failure says
 * whether a stop cut it (`cancelled`) or a call got no answer (`transient`).
 */
export async function readRecordedDeployMd({ exec, member, sha, baseBranch, gitRefPath = (c) => c }) {
    if (!SHA_RE.test(String(sha || ''))) return { ok: false, text: null, error: 'no base commit in the record', cancelled: false, transient: false };
    const anc = await exec({ member, command: `git merge-base --is-ancestor ${sha} origin/${baseBranch}`, label: 'Teardown: recorded base commit' });
    if (!anc || !anc.ok) return { ok: false, text: null, error: `${sha} is not on origin/${baseBranch} in this clone`, ...unanswered(anc) };
    const read = await readDeployMdAt({ exec, member, sha, gitRefPath });
    if (!read.ok || read.absent) return { ok: false, text: null, error: read.error || `no deploy.md at ${sha}`, cancelled: !!read.cancelled, transient: !!read.transient };
    return { ok: true, text: read.text, error: null };
}

// -----------------------------------------------------------------------------
// The controller: every placement calls into this one object.
// -----------------------------------------------------------------------------

/**
 * @param {{
 *   sprintId: string,
 *   repoKey: string|null,                 // repoKeyOf(); null: no records kept or acted on
 *   base: { sha: string|null, sectionText: string|null, unread?: boolean, checkLine?: boolean }, // unread: deploy.md could not be read; checkLine: hasCheckLine()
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
 *   run?: string,                         // token of this engine run (own record file)
 *   isPidAlive?: (pid: number) => boolean,
 * }} opts
 */
export function createTeardownController({
    sprintId, repoKey = null, base, baseBranch = 'main', gitRefPath = (c) => c,
    exec, directExec = null, resolveTarget, records,
    log = () => {}, publish = () => {}, isStopped = () => false,
    pid = process.pid, run: runToken = randomBytes(6).toString('hex'), isPidAlive = isEngineProcessAlive,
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
    /** files of leftover records that nothing can tear down this sprint (tried and reported once). */
    const hopelessRecords = new Set();
    const ownRecordFile = (member) => (repoKey ? records.path(member, repoKey, sprintId, runToken) : null);
    let primaryRunnable = false;

    function publishNow() {
        try {
            publish({
                events: events.map((e) => ({ cycle: e.cycle, member: e.member, when: e.when, status: e.status, message: e.message, foreignSprintId: e.foreignSprintId || null })),
                warnings: warnings(),
            });
        } catch { /* the run state is best-effort */ }
    }

    function record(event) {
        events.push(event);
        publishNow();
    }

    function note(key, message, publicMessage = message, recordFile = null) {
        if (notes.has(key)) return;
        notes.set(key, { message, publicMessage, recordFile });
        log(`[teardown] WARNING: ${message}`);
        publishNow();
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
        const sel = selectTeardown(parsedBase, kind, sprintId);
        return { target, kind, sel, shell: describeShell(target, kind) };
    }

    function noteNotRunnableHere(member, fit) {
        const publicMessage = `${notRunnableReason(fit.sel.problem, member, fit.shell, fit.sel.issues)}; the engine does not tear down on ${member}.`;
        const recordFile = ownRecordFile(member);
        note(`shell:${member}:${fit.shell}`, publicMessage, publicMessage, recordFile);
        return { message: withRecord(publicMessage, recordFile), publicMessage };
    }

    /** A message with the record it keeps, once that file is there (written by the first deploy). */
    function withRecord(message, recordFile) {
        return recordFile && fs.existsSync(recordFile) ? `${message} It keeps the instance record ${recordFile}.` : message;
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

    /** Runs one Teardown text and returns its event; the caller records it. */
    async function runOne({ member, text, when, cycle, forSprint = sprintId, foreignSprintId = null, deadline = null, target = null }) {
        // Picked once per run: a run inside the cycle keeps the workflow's
        // command(), which a stop cancels (atEnd then runs it again); only a
        // run that starts after the stop goes through the fleet client.
        const run = (isStopped() && directExec) ? directExec : exec;
        let r;
        try {
            r = await runTeardown({ sectionText: text, member, target, sprintId: forSprint, exec: run, log, deadline });
        } catch (err) {
            r = { status: 'failed', member, shell: describeShell(target, teardownShellOf(target)), reason: err && err.message ? err.message : String(err), publicReason: 'the teardown could not run', commands: [], check: null, ran: true };
        }
        // A failure while a stop arrived may only be the stop (a dropped call).
        if (r.cancelled || (r.status === 'failed' && run === exec && directExec && isStopped())) {
            log(foreignSprintId
                ? `[teardown] the teardown of the instance sprint ${foreignSprintId} left on ${member} was cut short by the stop; its record is kept for the next sprint.`
                : `[teardown] the teardown on ${member} was cut short by the stop; it runs again before the end of the sprint is reported.`);
            return { cycle, member, when, status: 'interrupted', message: null, result: r, foreignSprintId, ran: true, interrupted: true };
        }
        if (r.status === 'not-runnable' || r.status === 'absent') {
            r = { ...r, status: 'failed', reason: r.reason || 'deploy.md has no Teardown', ran: false };
        }
        const none = r.ran === false ? `Teardown FAILED on ${member}: ${r.reason}; nothing was stopped, the instance may still be up.` : null;
        return {
            cycle, member, when, status: r.status, message: none || formatTeardownResult(r), publicMessage: none || formatTeardownPublic(r),
            result: r, foreignSprintId, ran: r.ran !== false,
        };
    }

    function settle(event) {
        record(event);
        log(`[teardown] ${event.status === 'failed' ? 'WARNING: ' : ''}${event.message}`);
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
                const { message, publicMessage } = noteNotRunnableHere(member, fit);
                return { cycle, member, when, status: 'not-runnable', message, publicMessage, result: null, ran: false };
            }
            clearShellNotes(member);
            const ev = await runOne({ member, text: sectionText, when, cycle, deadline, target: fit.target });
            if (!ev.interrupted) settle(ev);
            if (ev.status === 'verified' && keepRecord) {
                log(`[teardown] WARNING: the prompt on ${member} could not be shown to have ended, so it may still start an instance after this teardown; the instance record ${ownRecordFile(member) || '(none)'} is kept for the next sprint.`);
            } else if (ev.status === 'verified') {
                pending.delete(member);
                // This member's earlier failures no longer hold: nothing is up.
                for (const e of events) if (e.member === member && !e.foreignSprintId) e.superseded = true;
                publishNow();
                if (repoKey) records.clear(ownRecordFile(member));
            } else if (ev.interrupted) {
                attemptedSinceDeploy.set(member, false);
            }
            return ev;
        });
    }

    /**
     * A record a gone sprint left: deploy.md re-read at its base commit. When
     * that text fails or cannot run here, this sprint's own frozen base text
     * is tried once (a Teardown fixed since then). When that one passes the
     * record goes, but a warning stays: it may have checked something else than
     * what the gone sprint started. When the commit cannot be
     * re-derived nothing is run. Never anything else.
     */
    function tearDownForeign({ member, rec, when, cycle }) {
        return track(member, async () => {
            log(`[teardown] an instance recorded by sprint ${rec.sprintId} (base ${rec.baseSha || 'unknown'}) was found on ${member}; tearing it down first.`);
            const common = { cycle, member, when, foreignSprintId: rec.sprintId, recordFile: rec.file };
            const target = await targetOf(member);
            const kind = teardownShellOf(target);
            const run = (isStopped() && directExec) ? directExec : exec;
            const derived = await readRecordedDeployMd({ exec: run, member, sha: rec.baseSha, baseBranch, gitRefPath });
            if (derived.cancelled || (!derived.ok && derived.transient && isStopped())) {
                log(`[teardown] reading the Teardown of sprint ${rec.sprintId} on ${member} was cut short by the stop; its record is kept for the next sprint.`);
                return { ...common, status: 'interrupted', message: null, result: null, ran: false, interrupted: true };
            }
            const attempt = async (text) => ({ ...(await runOne({ member, text, when, cycle, forSprint: rec.sprintId, foreignSprintId: rec.sprintId, target })), recordFile: rec.file });
            // An earlier failure of this same record says nothing more.
            const done = (event) => {
                for (const e of events) if (e.recordFile === rec.file) e.superseded = true;
                if (event.status === 'verified') records.clear(rec.file);
                return settle(event);
            };
            const kept = `Its instance record is ${rec.file}`;
            const oldText = derived.ok ? extractTeardownSection(derived.text) : null;
            const canRun = (text) => selectTeardown(parseTeardownSection(text), kind, rec.sprintId).runnable;
            let first = null;
            let problem = null;
            if (!derived.ok) problem = derived.transient ? 'its deploy.md could not be read' : `base commit not available on origin/${baseBranch}`;
            else if (kind === null) problem = "the member's OS and shell could not be resolved";
            else if (!canRun(oldText)) problem = `its Teardown is not runnable on this member (${describeShell(target, kind)})`;
            else {
                first = await attempt(oldText);
                if (first.interrupted) return first;
                if (first.status === 'verified') return done(first);
            }
            const tryCurrent = derived.ok && sectionText !== null && sectionText !== oldText && canRun(sectionText);
            if (tryCurrent) {
                log(`[teardown] ${first ? first.message : `the Teardown sprint ${rec.sprintId} was started with: ${problem}.`} Trying the current Teardown of origin/${baseBranch} for it.`);
                const second = await attempt(sectionText);
                if (second.interrupted) return second;
                if (second.status === 'verified') {
                    const oldCheck = selectTeardown(parseTeardownSection(oldText), kind, rec.sprintId).check;
                    const howToCheck = oldCheck ? 'with ' + quoted(clip(oldCheck.command)) : `as deploy.md at commit ${rec.baseSha} describes`;
                    const doubt = `the instance sprint ${rec.sprintId} left on ${member} may still be running: its own Teardown ${first ? 'failed' : 'cannot run there'}, and only the current Teardown of origin/${baseBranch} passed, which may stop something else. ` +
                        `Check it on ${member} ${howToCheck}, and stop it by hand if it is up.`;
                    note(`cleared:${rec.file}`, first ? `${doubt} Its own Teardown said: ${first.message}` : doubt, doubt);
                    const how = `with the current Teardown of origin/${baseBranch} (the one sprint ${rec.sprintId} was started with ${first ? 'failed' : 'cannot run on this member'})`;
                    return done({ ...second, message: `Teardown passed on ${member} ${how}.`, publicMessage: `Teardown passed on ${member} ${how}.` });
                }
                if (!first) first = second;
                else first = { ...first, message: `${first.message} The current Teardown failed too: ${second.message}`, publicMessage: `${first.publicMessage} The current Teardown of origin/${baseBranch} failed too.` };
            }
            if (first) return done({ ...first, message: `Instance left by sprint ${rec.sprintId}: ${first.message} ${kept}.`, publicMessage: `Instance left by sprint ${rec.sprintId}: ${first.publicMessage}` });
            const publicMessage = `leftover instance from sprint ${rec.sprintId} on member ${member} could not be torn down: ${problem}.`;
            const event = {
                ...common, status: 'failed', message: `${publicMessage} Nothing was run. ${kept}; remove that file once the instance is gone.`, publicMessage,
                result: null, ran: false, unrunnable: true, problem,
            };
            const before = events.find((e) => e.recordFile === rec.file && !e.superseded);
            if (derived.error) log(`[teardown] ${derived.error}`);
            if (derived.ok ? kind !== null : !derived.transient) hopelessRecords.add(rec.file);
            return before && before.message === event.message ? { ...event, repeated: true } : done(event);
        });
    }

    /**
     * Records of other sprints for this member and repository whose engine
     * is gone. A record whose engine still runs is left alone: it tears down
     * its own. A pid now used by another program is no engine.
     */
    function foreignRecords(member) {
        if (!repoKey) return [];
        // Any record this engine run did not write: another sprint's, or one an
        // earlier run of this same sprint id left (a relaunch after a crash).
        const all = records.list(member, repoKey).filter((r) => r.run !== runToken && !hopelessRecords.has(r.file));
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

    /** What still needs a human: failed teardowns, members the Teardown cannot run on, leftovers nothing could be run for. */
    function open() {
        const failed = events.filter((e) => e.status === 'failed' && !e.superseded);
        const out = [...[...notes.values()].map((n) => ({ ...n, message: withRecord(n.message, n.recordFile) })), ...failed.filter((e) => !e.unrunnable)];
        // One line per member, however many sprints left such a record.
        for (const member of new Set(failed.filter((e) => e.unrunnable).map((e) => e.member))) {
            const left = failed.filter((e) => e.unrunnable && e.member === member);
            if (left.length === 1) { out.push(left[0]); continue; }
            const some = left.slice(0, 5);
            const more = left.length > some.length ? `; and ${left.length - some.length} more` : '';
            const head = `${left.length} instances earlier sprints left on member ${member} could not be torn down`;
            out.push({
                message: `${head}: ${some.map((e) => `sprint ${e.foreignSprintId} (${e.problem}; record ${e.recordFile})`).join('; ')}${more}. Nothing was run. Remove each file once its instance is gone.`,
                publicMessage: `${head}: ${some.map((e) => `sprint ${e.foreignSprintId} (${e.problem})`).join('; ')}${more}.`,
            });
        }
        return out;
    }

    function warnings() {
        return open().map((w) => w.message);
    }

    /** The same for a pull request: no command output, no local path, bounded. */
    function publicWarnings() {
        const all = open().map((w) => w.publicMessage || w.message);
        const shown = all.slice(0, PUBLIC_WARNINGS_MAX).map((w) => (w.length > PUBLIC_WARNING_CHARS ? `${w.slice(0, PUBLIC_WARNING_CHARS)}...` : w));
        return all.length > shown.length ? [...shown, `${all.length - shown.length} more; see the sprint log.`] : shown;
    }

    return {
        /** Whether the engine tears down on the deployer member (set by prepare(), refreshed by beforeDeploy()). */
        get baseRunnable() { return primaryRunnable; },
        hasTeardown: sectionText !== null,
        events: () => events.slice(),
        recordPath: ownRecordFile,

        /**
         * Sprint start, for the deployer member: settles its shell and decides
         * whether the engine tears down there. A Teardown with commands that
         * has no block for that shell, or a shell that cannot be resolved, is
         * a loud warning, and the roles keep their own teardown wording.
         */
        async prepare(member) {
            if (sectionText !== null && !looksRunnable) {
                const why = teardownProblem(sectionText) || TEARDOWN_NOT_RUNNABLE;
                record({ cycle: 0, member, when: 'sprint start', status: 'not-runnable', message: `${why}.`, result: null });
                const notRun = `deploy.md's Teardown on origin/${baseBranch} is not run by the engine: ${why}.`;
                if (base.checkLine) note('not-run', `${notRun} An instance this sprint deploys may stay up.`);
                else log(`[teardown] ${notRun} The deploy and test roles follow deploy.md and their playbooks as before.`);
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
         * `reason` is safe for prompts and the pull request.
         * @returns {Promise<{ proceed: boolean, reason: string|null, events: object[], engineTeardown: boolean }>}
         */
        async beforeDeploy({ member, cycle }) {
            const ran = [];
            const fit = looksRunnable ? await fitOf(member) : null;
            const runnableHere = !!(fit && fit.sel.runnable);
            primaryRunnable = runnableHere;
            if (fit && !runnableHere) noteNotRunnableHere(member, fit);
            if (runnableHere) clearShellNotes(member);
            if (base && base.unread) note('unread', `deploy.md could not be read at origin/${baseBranch} at sprint start, so the engine runs no Teardown. An instance this sprint deploys may stay up.`);
            const steps = [];
            if (pending.has(member) && runnableHere) steps.push({ own: true });
            for (const rec of foreignRecords(member)) steps.push({ own: false, rec });
            for (const step of steps) {
                const event = step.own
                    ? await tearDownOwn({ member, when: 'before deploy', cycle })
                    : await tearDownForeign({ member, rec: step.rec, when: 'before deploy', cycle });
                if (!event.repeated) ran.push(event);
                if (event.interrupted) return { proceed: false, events: ran, engineTeardown: runnableHere, reason: 'deploy not started: the sprint was stopped during the teardown before it.' };
                if (event.status === 'failed' && event.ran && runnableHere) {
                    const fix = `fix the Teardown on origin/${baseBranch} for the next sprint`;
                    return {
                        proceed: false,
                        events: ran,
                        engineTeardown: runnableHere,
                        reason: `deploy not started: the teardown before it failed on ${member} -- ${event.publicMessage} ` + (step.own
                            ? `Stop the instance by hand (the teardown before the next deploy then passes), or ${fix}.`
                            : `Stop the instance and remove its instance record (the sprint log names the file), or ${fix}.`),
                    };
                }
            }
            if (looksRunnable) {
                pending.add(member);
                attemptedSinceDeploy.set(member, false);
                if (repoKey) records.write(member, repoKey, { sprintId, run: runToken, pid, baseSha: base.sha || null });
            }
            return { proceed: true, reason: null, events: ran, engineTeardown: runnableHere };
        },

        /**
         * After deploy (+ integration test) or a failed deploy. `keepRecord`:
         * the deployer gave no report, so its prompt may still be running and
         * start an instance later; the next deploy or sprint tears down again.
         */
        async afterDeploy({ member, cycle, when = 'after integration test', keepRecord = false }) {
            if (!pending.has(member)) return null;
            return tearDownOwn({ member, when, cycle, keepRecord });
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
                    const file = ownRecordFile(member);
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
                    failed.publicMessage = failed.message;
                    record(failed);
                    out.push(failed);
                    continue;
                }
                out.push(ev);
            }
            return out;
        },

        /** Warnings for the end result, the log and the run state. */
        warnings,
        /** Warnings for the pull request. */
        publicWarnings,
    };
}
