// KB (Knowledge Bank) work for fleet-sprint: the per-dispatch relevance-ranked read (kb_query), the vetting
// and forwarding of a role's kb_captures/kb_promotions payload (kb_capture/
// kb_promote), the per-round bible commit (kb_bible_commit), the once-per-sprint
// priming client (kb_session_prime/kb_import) and the prompt-construction
// helpers that hand a role's primed knowledge and promotion candidates to
// its dispatch prompt -- extracted move-only out of runner.js
// (apra-fleet-3swo.4.4 for the original KB work concern; apra-fleet-3swo.6.11
// for createKbPrimingClient, KB_SELF_INJECTING_ROLES, kbQueryTerms,
// kbKnowledgeBlock and kbPromotionBlock). runner.js re-exports every symbol
// it previously exported from this region, so existing importers of
// fleet-sprint/runner.js resolve unchanged.
//
// Every kb_* call here is BEST-EFFORT and NON-FATAL: a KB outage (cold KB,
// unreachable server, a rejected or throwing member call) must only be logged,
// never fail a dispatch.
//
// SCOPE IS THE SESSION, NOT AN ARGUMENT. No kb_* tool takes a repo/scope
// argument: a kb_* call operates on the calling session's own KB, and a
// MEMBER session resolves that member's registered work folder. So every
// member-targeted kb_* call here goes through the injected memberCall(member,
// tool, args) (member-call.mjs) -- a member-scoped session on that member --
// rather than the orchestrator's own callTool, whose FULL session would
// resolve the server's folder instead (the apra-fleet-tm7 repo-blindness
// class). The orchestrator's callTool is used only for member_detail, to
// learn each member's id and type.

import { createHash } from 'node:crypto';
import path from 'node:path';
import { ROLES, wrapUntrustedBlock } from './contracts.mjs';
import { toolErrorText } from './mcp-result.mjs';
import { cleanQueryTerms } from './kb-hints.mjs';
import { E_MEMBER_FLEET_TOO_OLD, memberFleetUpgradeFix } from './member-call.mjs';
import { readToolsList } from './tools-list.mjs';

// Local, validated role constant -- mirrors runner.js's own roleConst()
// pattern (kb.mjs does not import runner.js's private helper, to avoid a
// module import cycle) so a rename/typo in contracts.ROLES still throws
// here at module-load time instead of silently narrowing KB_PROMOTER_ROLES
// to nothing.
function kbRoleConst(name) {
    if (!ROLES.includes(name)) {
        throw new Error(`[Role Contract] '${name}' is not a member of contracts.ROLES: ${ROLES.join(', ')}`);
    }
    return name;
}
const ROLE_REVIEWER = kbRoleConst('reviewer');
// Same mirrored-local pattern as ROLE_REVIEWER above, needed by
// KB_SELF_INJECTING_ROLES below (moved verbatim from runner.js, which still
// keeps its own module-private ROLE_DOER for its other call sites).
const ROLE_DOER = kbRoleConst('doer');
const ROLE_HARVESTER = kbRoleConst('harvester');

/**
 * Cap on primed entries carried into a dispatch prompt. kb_session_prime can
 * return up to ~28 (10 direct FTS hits + 3 global + 5 graph-neighbour + 5
 * project-bible + 5 global-bible); a dispatch prompt is not a place to spend
 * that much budget on context the role may not need, and the entries are
 * already returned in relevance order.
 */
export const KB_MAX_KNOWLEDGE_ENTRIES = 12;

/** Longest summary the knowledge block carries; longer ones are cut on a word boundary and end in "...". */
export const KB_BLOCK_SUMMARY_MAX = 300;

/** Source files listed per knowledge-block entry; the rest are counted in a trailing "+N more" item. */
export const KB_BLOCK_SOURCE_FILES_MAX = 3;

/**
 * A summary capped at `max` chars (the "..." included), cut at the last
 * whitespace before the cap. A summary with no usable break (one long token)
 * is cut mid-word rather than overrunning the cap. Non-strings pass through.
 *
 * @param {unknown} summary
 * @param {number} [max]
 * @returns {unknown}
 */
export function capKbBlockSummary(summary, max = KB_BLOCK_SUMMARY_MAX) {
    if (typeof summary !== 'string' || summary.length <= max) return summary;
    const room = summary.slice(0, max - 3);
    const brk = room.search(/\s\S*$/);
    const cut = brk > max / 2 ? room.slice(0, brk) : room;
    return cut.trimEnd() + '...';
}

/**
 * The first `max` source files, followed by a "+N more" string when N more
 * exist. Non-arrays pass through.
 *
 * @param {unknown} files
 * @param {number} [max]
 * @returns {unknown}
 */
export function trimKbBlockSourceFiles(files, max = KB_BLOCK_SOURCE_FILES_MAX) {
    if (!Array.isArray(files) || files.length <= max) return files;
    return [...files.slice(0, max), `+${files.length - max} more`];
}

/**
 * The injection rule for every engine-built knowledge block: only CONFIRMED
 * entries that sit outside any unresolved contradiction reach a role prompt.
 * INFERRED/UNVERIFIED entries are the sprint's own unreviewed captures, and a
 * flagged or contradiction_of entry is one the KB itself says is disputed --
 * neither is knowledge a role should build on without checking.
 *
 * kb_query is ASKED for exactly this set (confidence + exclude_disputed), but
 * the engine re-applies it on every path regardless: an older fleet server
 * ignores the unknown params, kb_session_prime has no such filter, and a
 * hand-edited bible can carry anything. Defense in depth, not duplication.
 *
 * @param {object} e
 * @returns {boolean}
 */
export function isInjectableKbEntry(e) {
    return Boolean(e)
        && e.confidence === 'CONFIRMED'
        && !e.flagged_for_review
        && !e.contradiction_of;
}

/**
 * KB trust pipeline Phase 2, execution half for this engine.
 *
 * The role output schemas are SHARED with apra-pm (contracts.mjs loads them from
 * apra-pm/agents/schemas), so every role dispatched here is now asked for
 * kb_captures, and the reviewer for kb_promotions. Without a consumer those
 * fields would be silently dropped -- the knowledge would be gathered and
 * thrown away. This is that consumer.
 *
 * This engine runs in-process with an injected memberCall, so it makes the kb_capture
 * and kb_promote calls DIRECTLY, as the member whose repo learned them. Judgment still belongs to the role; execution
 * belongs here.
 *
 * Validation reflects the provider invariants: a capture must cite at least one source file (SqliteProvider
 * rejects an entry the freshness sweep can never stale), a promotion needs a
 * recorded evidence string, and kb_promotions is refused from any role other
 * than reviewer -- widening capture to four roles must not widen promotion.
 *
 * @param {{ memberCall?: (member: object, name: string, args: object) => Promise<any>, log?: Function }} opts
 * @returns {{ apply: (role: string, member: object, result: any) => Promise<{captured: number, promoted: number, refused: number}> }}
 */
export const KB_PROMOTER_ROLES = Object.freeze(new Set([ROLE_REVIEWER]));
export const KB_MIN_PROMOTE_REASON = 20;
export const KB_CAPTURE_TYPES = Object.freeze(['knowledge', 'learning', 'runbook']);

// Capture lint length bounds (characters): title 8-160, summary 20-500, content
// 40-2000. Counted in code points; toward the minimums a character of a script
// written without spaces counts twice (see kbTextLen). Measured on real entries: at these caps 2 of 609 titles and 1 of 609
// summaries are over. The doer, reviewer and harvester output schemas state these
// bounds and the other rules in the kb_captures item description
// (test/kb-capture-rubric-schema.test.mjs keeps them in step).
export const KB_MIN_CAPTURE_TITLE = 8;
export const KB_MAX_CAPTURE_TITLE = 160;
export const KB_MIN_CAPTURE_SUMMARY = 20;
export const KB_MAX_CAPTURE_SUMMARY = 500;
export const KB_MIN_CAPTURE_CONTENT = 40;
export const KB_MAX_CAPTURE_CONTENT = 2000;
// Content must add at least this many normalised characters beyond the
// summary, or it only repeats the summary.
export const KB_MIN_CONTENT_EXTRA = 40;
// Near-duplicate content: at least this share of its distinct words is in the
// summary AND it brings fewer than this many new words. Real entries with added
// content stay under 0.4 overlap, so the gap is wide.
export const KB_REPEAT_MIN_OVERLAP = 0.7;
export const KB_REPEAT_MAX_NEW_WORDS = 12;
// The word-overlap test needs at least this many words on each side: shorter
// text, or a script written without spaces, has too few words to compare.
export const KB_REPEAT_MIN_WORDS = 5;

// A double-brace placeholder token ({{<word>.<KEY>}}), built generically so no
// particular placeholder prefix is spelled out here. Code spans and fenced
// blocks are not judged (template syntax quoted as code is documentation).
const KB_PLACEHOLDER_RE = new RegExp('(?<!\\$)\\{\\{\\s*[A-Za-z_][A-Za-z0-9_]*\\.[A-Za-z0-9_]+\\s*\\}\\}');
// A raw credential: a provider token shape, a JWT, a PEM private-key header, or a
// random-looking (digit or mixed case) Bearer/Basic value. Mirrors
// BIBLE_SECRET_SHAPES in the server's bible export.
const KB_SECRET_RE = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abeoprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|glpat-[A-Za-z0-9_-]{20,}|sk-(?:ant|proj)-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{30,}|eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,})|\b[Bb]earer\s+(?=[A-Za-z0-9._~+\/=-]*(?:[0-9]|[A-Z][A-Za-z0-9._~+\/=-]*[a-z]|[a-z][A-Za-z0-9._~+\/=-]*[A-Z]))[A-Za-z0-9._~+\/=-]{20,}|\bBasic\s+(?=[A-Za-z0-9+\/]*(?:[0-9]|[A-Z][A-Za-z0-9+\/]*[a-z]|[a-z][A-Za-z0-9+\/]*[A-Z]))[A-Za-z0-9+\/]{20,}={0,2}(?![A-Za-z0-9._~+\/=-])|-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
/** Whether `text` holds a raw credential (KB_SECRET_RE). */
export function hasSecretShape(text) {
    return KB_SECRET_RE.test(text);
}
// First-person narrative words as whole words, lowercase or Title case only: an
// all-caps US, ME or WE is a name. A path, flag or dotted name (us-east-1, my.cnf,
// C:\Users\me) is not a word here, nor is a unit after a number (50 us) or a
// flag's value (--assign-to me).
// Title case counts only where a sentence starts (start of text, after . ! ? :
// or a line break, or after an opening bracket): mid-sentence "Me" is a name.
// The lookahead in front of that lookbehind keeps the scan linear: without it
// the lookbehind runs at every position and rescans each whitespace run.
export const KB_FIRST_PERSON_RE = /(?<![\w/\\.-])(?<!\d[)\]]?\s)(?<!--[\w-]+[ =])(?:me|my|we|our|us|(?=Me|My|We|Our|Us)(?<=(?:^|[.!?:]\s+|\n[ \t]*(?:[-*>+][ \t]+)?|[(\[]))(?:Me|My|We|Our|Us))(?![\w/\\-]|\.\w)/;
// The pronoun I, except as a numeral after a noun that takes one (Phase I).
const KB_FIRST_PERSON_I_RE = /(?<![\w/\\.-])(?<!\b(?:Phase|Type|Tier|Part|Stage|Class|Level|Step|Section|Chapter|Volume|Gen|Rev|Series|Group|Category|Mark|Appendix|Annex|Option|Figure|Table|Article|Exhibit|Act|Book|Round|Grade|Schedule|Title)\s)I(?![\w/\\-]|\.\w)/;
// Source-like file extensions for the line-reference rule; the second list
// holds the ones that are also country TLDs.
const KB_SRC_EXT = '[cmt]?[jt]sx?|rb|go|java|kts?|scala|c|h|cpp|cxx|hpp|hh|cs|fs|swift|m|php|lua|bash|zsh|ps1|psm1|bat|cmd|sql|vue|svelte|html?|s?css|less|jsonc?|ya?ml|toml|ini|xml|txt|gradle|cmake|proto|graphql|dart|exs?|erl|hs|clj|r|jl|zig';
const KB_TLD_EXT = 'cc|md|mk|ml|mm|pl|py|rs|sh|tf';
// Product names spelled like a .js file (Node.js:18 is a version, not a line).
const KB_JS_PRODUCTS = 'Node|Next|Nuxt|Vue|Deno|Express|Ember|Three|Chart|Alpine|Solid|Nest';
// A line-number reference: a path:digits token, or "line N" unless it is "line
// N of/in <a name with no source extension>" ("line 1 of the CSV"). A path:digits token
// names a source-like extension, with a separator (src/a.ts:42, C:\src\a.cs:7)
// or as a bare file name (kb.mjs:130, a.test.ts:12). A hostname:port
// (registry.npmjs.org:443) or a URL authority (https://host.dev:8080) is not
// one. Extensions that are also
// country TLDs (.pl, .sh, .md ...) count only as name.ext, so
// api.example.pl:443 is a host, and never on a well-known port.
// Known false negative: a one-label file of that kind on a well-known port
// (a.py:22) has the same shape as a host (example.py:22) and is not flagged.
const KB_LINE_REF_RE = new RegExp([
    `(?<![\\w.\\/\\\\:-])(?:[A-Za-z]:)?(?:[\\w.-]*[\\/\\\\])+[\\w.-]*\\.(?:${KB_SRC_EXT}|${KB_TLD_EXT}):\\d+`,
    `(?<![\\w.\\/\\\\:-])(?!(?:${KB_JS_PRODUCTS})\\.js:)[\\w-]+(?:\\.[\\w-]+)*\\.(?:${KB_SRC_EXT}):\\d+`,
    `(?<![\\w.\\/\\\\:-])[\\w-]+\\.(?:${KB_TLD_EXT}):(?!(?:22|80|443|8080|8443)\\b)\\d+`,
    `\\bline\\s+\\d+\\b(?!\\s+(?:of|in)\\s+(?:the\\s+)?(?![\\w.\\/\\\\-]*\\.(?:${KB_SRC_EXT}|${KB_TLD_EXT})\\b)[\\w-])`,
].join('|'), 'i');
// Typographic punctuation a model emits on any target, folded to its ASCII
// form before the lint and the write. Other non-ASCII text (letters in any
// script, symbols) is kept.
const KB_TYPOGRAPHIC = [
    [/[\u2010-\u2013\u2212]/g, '-'],
    [/[\u2014\u2015]/g, '--'],
    [/[\u2018\u2019\u201A\u201B\u2032]/g, "'"],
    [/[\u201C\u201D\u201E\u201F\u2033]/g, '"'],
    [/\u2026/g, '...'],
    [/[\u00A0\u2007\u202F]/g, ' '],
    [/\u2192/g, '->'],
    [/\u2190/g, '<-'],
    [/\u21D2/g, '=>'],
];
// Control characters (tab, LF and CR excepted), bidi embedding, override and
// isolate controls, and invisible operators: text that reads differently from
// what it stores. Refused.
const KB_HIDDEN_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2060-\u2064\u2066-\u2069]/;
// Invisible characters natural-language text carries routinely (soft hyphen,
// direction marks, zero-width space, Mongolian vowel separator, byte-order
// mark, deprecated format and annotation characters): removed outside code,
// not refused. The zero-width joiner and non-joiner are kept (some scripts
// need them).
const KB_STRIP_CHAR_RE = /[\u00AD\u061C\u180E\u200B\u200E\u200F\u206A-\u206F\uFEFF\uFFF9-\uFFFB]/g;
// Fenced blocks (``` or ~~~) and backticked spans, in one left-to-right scan:
// the code the lint does not judge and the fold does not touch.
const KB_CODE_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`/g;
// Scripts written without spaces between words.
const KB_UNSPACED_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
// Suffix of a field cut to its maximum length.
export const KB_TRUNCATED_MARKER = ' [truncated]';

// Lower case, letters (any script), marks and digits only, single spaces.
function kbNormText(s) {
    return String(s).toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim();
}

// Length toward the minimums: code points, with a character of a script
// written without spaces counted twice (a 7-character Chinese title is whole).
function kbTextLen(s) {
    let n = 0;
    for (const ch of String(s)) n += KB_UNSPACED_RE.test(ch) ? 2 : 1;
    return n;
}

// Fold typographic punctuation and remove KB_STRIP_CHAR_RE characters, outside
// code only: code spans and fenced blocks are kept byte for byte.
function kbFoldTypographic(s) {
    const str = String(s);
    const fold = (t) => {
        let out = t.replace(KB_STRIP_CHAR_RE, '');
        for (const [re, to] of KB_TYPOGRAPHIC) out = out.replace(re, to);
        return out;
    };
    let out = '';
    let at = 0;
    for (const m of str.matchAll(KB_CODE_RE)) {
        out += fold(str.slice(at, m.index)) + m[0];
        at = m.index + m[0].length;
    }
    return out + fold(str.slice(at));
}

// Cut to `max` code points (never splitting a surrogate pair), marker included.
function kbTruncate(s, max) {
    const cps = Array.from(s);
    return cps.length > max ? `${cps.slice(0, max - KB_TRUNCATED_MARKER.length).join('').trimEnd()}${KB_TRUNCATED_MARKER}` : s;
}

// Text with fenced blocks (``` or ~~~) and backticked spans removed.
function kbWithoutCode(s) {
    return String(s).replace(KB_CODE_RE, ' ');
}

// Text with code and quoted spans removed: a quoted error message is not the
// writer's own voice. A double-quoted span may run over single line breaks,
// never a blank line (each line matches one way only: no backtracking blowup). A single quote opens a span only when no letter precedes
// it and closes one only when no letter follows it (apostrophes are not quotes).
function kbWithoutQuoted(s) {
    return kbWithoutCode(s).replace(/"[^"\n]*(?:\n[^\S\n]*[^"\s][^"\n]*)*"/g, ' ').replace(/(?<![\w'])'[^'\n]*'(?![\w'])/g, ' ');
}

// True when content only repeats the summary: equal, the summary plus a few
// characters, or nearly the same words (edited, reordered, or a prefix).
function kbRepeatsSummary(summary, content) {
    const ns = kbNormText(summary);
    const nc = kbNormText(content);
    if (nc === ns || (nc.includes(ns) && kbTextLen(nc) - kbTextLen(ns) < KB_MIN_CONTENT_EXTRA)) return true;
    const summaryWords = new Set(ns.split(' '));
    const contentWords = new Set(nc.split(' '));
    if (summaryWords.size < KB_REPEAT_MIN_WORDS || contentWords.size < KB_REPEAT_MIN_WORDS) return false;
    const newWords = [...contentWords].filter((w) => !summaryWords.has(w)).length;
    return newWords < KB_REPEAT_MAX_NEW_WORDS && (contentWords.size - newWords) / contentWords.size >= KB_REPEAT_MIN_OVERLAP;
}

// Fold typographic punctuation and strip routine invisible characters outside
// code (kbFoldTypographic). Returns { title, summary, content } (content
// trimmed) -- the text the lint judges, whole -- and `cut`: the same fields
// cut to their maximums (ending with KB_TRUNCATED_MARKER), the text written,
// with `truncated` naming the fields cut.
function kbPrepareCapture(c) {
    const truncated = [];
    const cutTo = (field, s, max) => {
        const out = kbTruncate(s, max);
        if (out !== s) truncated.push(field);
        return out;
    };
    const p = {
        title: kbFoldTypographic(c.title),
        summary: kbFoldTypographic(c.summary),
        content: kbFoldTypographic(c.content).trim(),
    };
    p.cut = {
        title: cutTo('title', p.title, KB_MAX_CAPTURE_TITLE),
        summary: cutTo('summary', p.summary, KB_MAX_CAPTURE_SUMMARY),
        content: cutTo('content', p.content, KB_MAX_CAPTURE_CONTENT),
    };
    p.truncated = truncated;
    return p;
}

// Lint one prepared capture (see kbPrepareCapture). Returns null when it
// passes, or { rule, text } (text: "rule <name>: <detail>") for the first rule
// it fails.
function lintKbCapture(p, symbols) {
    const fail = (rule, detail) => ({ rule, text: `rule ${rule}: ${detail}` });
    const all = [p.title, p.summary, p.content];
    if (all.some((s) => KB_HIDDEN_CHAR_RE.test(s))) return fail('hidden-character', 'control, bidi or invisible formatting character');
    if (kbTextLen(p.title) < KB_MIN_CAPTURE_TITLE) return fail('length', `title under ${KB_MIN_CAPTURE_TITLE} chars`);
    if (kbTextLen(p.summary) < KB_MIN_CAPTURE_SUMMARY) return fail('length', `summary under ${KB_MIN_CAPTURE_SUMMARY} chars`);
    if (p.content.length > 0 && kbTextLen(p.content) < KB_MIN_CAPTURE_CONTENT) return fail('length', `content under ${KB_MIN_CAPTURE_CONTENT} chars`);
    if (all.some((s) => KB_PLACEHOLDER_RE.test(kbWithoutCode(s)))) return fail('placeholder', 'double-brace placeholder token');
    if (all.some(hasSecretShape)) return fail('secret', 'token-shaped credential');
    if (all.map(kbWithoutQuoted).some((s) => KB_FIRST_PERSON_RE.test(s) || KB_FIRST_PERSON_I_RE.test(s))) return fail('first-person', 'narrative first-person word');
    const named = Array.isArray(symbols) && symbols.some((s) => typeof s === 'string' && s.trim().length > 0);
    if (!named && all.some((s) => KB_LINE_REF_RE.test(s))) return fail('line-number-only', 'line reference with no symbol named');
    if (p.content.length > 0 && kbRepeatsSummary(p.summary, p.content)) return fail('content-repeats-summary', 'content repeats the summary');
    return null;
}

/**
 * True when an MCP tool result represents a tool-level failure. The MCP client
 * resolves such results instead of throwing (apra-fleet-23c), so callers that
 * only catch exceptions silently treat failures as successes. (memberCall
 * throws a typed MemberCallError instead; both shapes are handled.)
 */
function isToolError(res) {
    return !!(res && typeof res === 'object' && res.isError === true);
}

/** The path rule kb_bible_commit applies to evidence_files: relative, no `..` segment, no drive or UNC root. */
function isRepoRelativePath(file) {
    if (path.posix.isAbsolute(file) || path.win32.isAbsolute(file) || /^[A-Za-z]:/.test(file)) return false;
    return !file.split(/[\\/]+/).includes('..');
}

/**
 * @param {string} role
 * @param {object} result the role's structured output
 * @param {{ mayJudge?: boolean }} [opts] whether this role may promote, discard
 *   and demote in THIS output: always the reviewer, and the harvester only
 *   while its harvest review offer is open (createKbWorkClient apply()).
 */
export function vetKbWork(role, result, { mayJudge = KB_PROMOTER_ROLES.has(role) } = {}) {
    const captures = [];
    const promotions = [];
    const refused = [];
    const demotions = [];
    // Rule names of the captures the lint refused, and the captures it cut.
    const lintRefused = [];
    const truncated = [];

    const rawCaptures = (result && Array.isArray(result.kb_captures)) ? result.kb_captures : [];
    for (const c of rawCaptures) {
        if (!c || typeof c.title !== 'string' || typeof c.summary !== 'string') {
            refused.push(`${role}: capture missing title/summary`);
            continue;
        }
        if (!Array.isArray(c.source_files) || c.source_files.length === 0) {
            refused.push(`${role}: capture "${c.title}" cites no source files`);
            continue;
        }
        if (!KB_CAPTURE_TYPES.includes(c.type)) {
            refused.push(`${role}: capture "${c.title}" has unsupported type ${String(c.type)}`);
            continue;
        }
        // apra-fleet-23c: kbCaptureSchema requires content (z.string().min(1)).
        // Omitting it here meant every kb_capture the engine sent failed zod
        // validation at the MCP boundary and persisted nothing.
        if (typeof c.content !== 'string' || c.content.trim().length === 0) {
            refused.push(`${role}: capture "${c.title}" has no content`);
            continue;
        }
        const p = kbPrepareCapture(c);
        const lint = lintKbCapture(p, c.symbols);
        if (lint) {
            refused.push(`${role}: capture "${c.title}" refused -- ${lint.text}`);
            lintRefused.push(lint.rule);
            continue;
        }
        if (p.truncated.length > 0) truncated.push(`${role}: capture "${p.cut.title}" ${p.truncated.join(', ')} cut to the maximum length`);
        captures.push({
            type: c.type,
            title: p.cut.title,
            summary: p.cut.summary,
            content: p.cut.content,
            source_files: c.source_files,
            symbols: Array.isArray(c.symbols) ? c.symbols : [],
        });
    }

    const rawPromotions = (result && Array.isArray(result.kb_promotions)) ? result.kb_promotions : [];
    if (rawPromotions.length > 0 && !mayJudge) {
        refused.push(`${role}: kb_promotions refused -- this role was not offered entries to judge`);
    } else {
        for (const p of rawPromotions) {
            if (!p || typeof p.id !== 'string' || p.id.length === 0) {
                refused.push(`${role}: promotion missing id`);
                continue;
            }
            if (typeof p.reason !== 'string' || p.reason.trim().length < KB_MIN_PROMOTE_REASON) {
                refused.push(`${role}: promotion ${p.id} has no recorded evidence`);
                continue;
            }
            promotions.push({ id: p.id, reason: p.reason.trim() });
        }
    }

    // kb_discards: the reviewer's DISCARD judgement on a promotion candidate.
    // Same role gate and evidence bar as kb_promotions -- a discard removes an
    // entry from every read, so it is no less consequential than a promotion.
    const discards = [];
    const rawDiscards = (result && Array.isArray(result.kb_discards)) ? result.kb_discards : [];
    if (rawDiscards.length > 0 && !mayJudge) {
        refused.push(`${role}: kb_discards refused -- this role was not offered entries to judge`);
    } else {
        for (const d of rawDiscards) {
            if (!d || typeof d.id !== 'string' || d.id.length === 0) {
                refused.push(`${role}: discard missing id`);
                continue;
            }
            if (typeof d.reason !== 'string' || d.reason.trim().length < KB_MIN_PROMOTE_REASON) {
                refused.push(`${role}: discard ${d.id} has no recorded evidence`);
                continue;
            }
            discards.push({ id: d.id, reason: d.reason.trim() });
        }
    }

    // kb_demotions: the final reviewer's DEMOTE judgement -- an offered
    // CONFIRMED entry whose claim is false at the sprint branch HEAD. Same
    // role gate and reason bar as kb_promotions and kb_discards, plus at
    // least one evidence file: the withdrawal it becomes (kb_bible_commit
    // `withdrawals`) refuses one without, so it is refused here first.
    const rawDemotions = (result && Array.isArray(result.kb_demotions)) ? result.kb_demotions : [];
    if (rawDemotions.length > 0 && !mayJudge) {
        refused.push(`${role}: kb_demotions refused -- this role was not offered entries to judge`);
    } else {
        for (const d of rawDemotions) {
            if (!d || typeof d.id !== 'string' || d.id.length === 0) {
                refused.push(`${role}: demotion missing id`);
                continue;
            }
            // kb_bible_commit measures the note after collapsing whitespace
            // and takes only repo-relative paths, and one bad withdrawal makes
            // it reject the WHOLE call. Apply its rules here, so a bad
            // demotion costs only itself.
            const reason = typeof d.reason === 'string' ? d.reason.replace(/\s+/g, ' ').trim() : '';
            if (reason.length < KB_MIN_PROMOTE_REASON) {
                refused.push(`${role}: demotion ${d.id} has no recorded evidence`);
                continue;
            }
            const named = Array.isArray(d.evidence_files)
                ? d.evidence_files.filter((f) => typeof f === 'string' && f.length > 0)
                : [];
            const evidenceFiles = named.filter(isRepoRelativePath);
            if (evidenceFiles.length === 0) {
                refused.push(`${role}: demotion ${d.id} names no evidence file`
                    + (named.length > 0 ? ` by a repo-relative path (got ${named.join(', ')})` : ''));
                continue;
            }
            demotions.push({ id: d.id, reason, evidence_files: evidenceFiles });
        }
    }

    // One output may not judge the same entry more than one way: an id in
    // more than one of kb_promotions, kb_discards and kb_demotions is refused
    // in EVERY list it appears in, with a refusal logged per side naming the
    // other judgements. The pre-existing two-way promote/discard behaviour is
    // preserved exactly for the cases it already covered.
    const promotionIds = new Set(promotions.map((p) => p.id));
    const discardIds = new Set(discards.map((d) => d.id));
    const demotionIds = new Set(demotions.map((d) => d.id));
    const conflicted = new Set();
    for (const id of promotionIds) if (discardIds.has(id) || demotionIds.has(id)) conflicted.add(id);
    for (const id of discardIds) if (promotionIds.has(id) || demotionIds.has(id)) conflicted.add(id);
    for (const id of demotionIds) if (promotionIds.has(id) || discardIds.has(id)) conflicted.add(id);

    const otherSidesFor = (id, excludeKind) => {
        const sides = [];
        if (excludeKind !== 'promotion' && promotionIds.has(id)) sides.push('promotes');
        if (excludeKind !== 'discard' && discardIds.has(id)) sides.push('discards');
        if (excludeKind !== 'demotion' && demotionIds.has(id)) sides.push('demotes');
        return sides;
    };
    for (const p of promotions) {
        if (conflicted.has(p.id)) refused.push(`${role}: promotion ${p.id} refused -- the same output also ${otherSidesFor(p.id, 'promotion').join(' and ')} it (promote reason: ${p.reason})`);
    }
    for (const d of discards) {
        if (conflicted.has(d.id)) refused.push(`${role}: discard ${d.id} refused -- the same output also ${otherSidesFor(d.id, 'discard').join(' and ')} it (discard reason: ${d.reason})`);
    }
    for (const d of demotions) {
        if (conflicted.has(d.id)) refused.push(`${role}: demotion ${d.id} refused -- the same output also ${otherSidesFor(d.id, 'demotion').join(' and ')} it (demote reason: ${d.reason})`);
    }

    return {
        captures,
        promotions: promotions.filter((p) => !conflicted.has(p.id)),
        discards: discards.filter((d) => !conflicted.has(d.id)),
        demotions: demotions.filter((d) => !conflicted.has(d.id)),
        refused,
        lintRefused,
        truncated,
    };
}

/** Max promotion candidates offered to one reviewer, so the prompt stays bounded. */
export const KB_MAX_PROMOTION_CANDIDATES = 40;

/** Max demotion candidates offered to one reviewer, so the prompt stays bounded. */
export const KB_MAX_DEMOTION_CANDIDATES = 20;

/**
 * How many owned CONFIRMED rows the demotion-candidate READ asks for, which is
 * deliberately NOT the offer cap above.
 *
 * The cap is an OFFER cap -- how much of this prompt the candidate block may
 * occupy. Using it as the read limit instead makes it a PRE-filter: a
 * maintainer holding more owned CONFIRMED rows than the cap has an arbitrary
 * 20 of them fetched, and the eligibility/changed-file filters then run over
 * that arbitrary slice, so a genuinely relevant entry can be truncated away
 * before anything ever looks at whether it is relevant. Read wide, filter,
 * THEN cap.
 */
export const KB_DEMOTION_READ_LIMIT = 500;

/**
 * How many entries the harvest review offers the harvester, promotion and
 * demotion candidates together (re-verification rows ride on top: they are
 * confirmations already owed a second look). Each kind may use the whole
 * budget when the other has little to offer, and is guaranteed half of it
 * otherwise, so a sprint that left many captures unjudged cannot starve the
 * look at older CONFIRMED entries.
 */
export const KB_HARVEST_REVIEW_LIMIT = 20;

/**
 * Order `rows` for the harvest review's rotation: a stable pseudo-random order
 * per `seed` (the sprint), so successive sprints look at different entries
 * and the whole bible is covered over time without any stored review state.
 *
 * @param {object[]} rows
 * @param {string|number|null} seed
 * @returns {object[]}
 */
export function rotateForHarvest(rows, seed) {
    const key = (e) => createHash('sha256').update(`${seed ?? ''}|${e.id}`).digest('hex');
    return rows.map((e) => [key(e), e]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([, e]) => e);
}

/**
 * Split the harvest review budget between the two kinds (see
 * KB_HARVEST_REVIEW_LIMIT).
 * @returns {{ promotions: number, demotions: number }}
 */
export function splitHarvestBudget(promotionCount, demotionCount, limit = KB_HARVEST_REVIEW_LIMIT) {
    const promotions = Math.min(promotionCount, Math.max(Math.ceil(limit / 2), limit - demotionCount));
    return { promotions, demotions: Math.min(demotionCount, limit - promotions) };
}

/**
 * The EXACT kb_query arguments demotionCandidates issues, as a standalone
 * pure function so the real read path can be exercised end-to-end against a
 * real member session (tests/knowledge/) rather than only against a fake that
 * re-states these arguments and therefore cannot catch them being wrong.
 *
 * Every field is load-bearing, and the previous shape of this read returned
 * nothing in a real sprint:
 *
 *  - `own_scope: true` is the whole fix. In a MEMBER session getSelfReadKb
 *    routes any read that does not explicitly name INFERRED/UNVERIFIED to the
 *    member's CHECKOUT BIBLE VIEW, and bible-import.ts stamps every row of
 *    that view `tags: []` -- so a CONFIRMED read filtered by a member tag can
 *    never match anything, in any sprint. own_scope forces the PER-REPO DB
 *    with the caller's own ownerTag applied, which is exactly the row set
 *    kb_demote's ownerTag check can act on.
 *  - `tag` is still required: kb_query refuses a call carrying neither
 *    `query`, `tag` nor `flagged_only`, and this is a listing, not a search.
 *    It names the same member tag own_scope's server-side ownerTag applies.
 *  - `confidence: ['CONFIRMED']` -- kb_demote refuses anything else
 *    (E-DEMOTE-NOT-CONFIRMED).
 *  - `include_stale: true` and `exclude_disputed: false` ADMIT the rows most
 *    worth demoting. SqliteProvider.demote() documents a STALE entry as
 *    demotable on purpose (staleness is a freshness verdict; trust is a
 *    separate axis), and a contradiction-flagged row is likewise demotable.
 *    The default read drops both, which silently excluded the best
 *    candidates.
 *  - include_stale ALSO admits SUPERSEDED rows (kb_query maps the one input
 *    flag onto both provider options), and kb_demote refuses those
 *    (E-DEMOTE-SUPERSEDED) -- so the caller must drop them itself. See
 *    isDemotableCandidate below.
 *
 * @param {string} memberId the maintainer member uuid whose session the read runs in
 * @returns {object} kb_query arguments
 */
export function buildDemotionCandidateQuery(memberId) {
    return {
        tag: `member:${memberId}`,
        own_scope: true,
        confidence: ['CONFIRMED'],
        include_stale: true,
        exclude_disputed: false,
        limit: KB_DEMOTION_READ_LIMIT,
    };
}

/**
 * The OTHER half of the final review's demotion-candidate read: every
 * CONFIRMED entry (not only the maintainer's own) citing one of `files`.
 *
 * Demotions are no longer kb_demote calls bound to the caller's own rows:
 * they become withdrawals in the branch's bible commit, which admit any entry
 * the bible holds. A MEMBER-session CONFIRMED read without own_scope is
 * answered from the member's checkout bible view (every CONFIRMED entry the
 * branch's bible carries, whoever captured it); `files` makes the read a hard
 * file filter so it stays bounded. buildDemotionCandidateQuery (own_scope)
 * still runs alongside it for the maintainer's own CONFIRMED rows that are not
 * in the bible yet (promoted this sprint, confirmation not yet committed).
 *
 * @param {string[]} files the sprint's changed files
 * @returns {object} kb_query arguments
 */
export function buildBibleDemotionCandidateQuery(files) {
    return {
        files: [...files],
        confidence: ['CONFIRMED'],
        include_stale: true,
        exclude_disputed: false,
        limit: KB_DEMOTION_READ_LIMIT,
    };
}

/**
 * The tool a maintainer's session must list for a demotion to be offered.
 * kb_capabilities ships in the same apra-fleet build as kb_bible_commit's
 * `withdrawals` / `restore_ids`, so its presence is the version gate; its
 * answer ({contract, routes, branch_aware, query_filters?}) says what the
 * maintainer's project KB serves.
 */
export const KB_CAPABILITIES_TOOL = 'kb_capabilities';

/**
 * The minimum bible rules revision a kb_maintainer's fleet server must report
 * (kb_capabilities `fleet_build.bible_rules`) before the engine runs
 * kb_bible_commit there. kb_bible_commit runs in the maintainer's INSTALLED
 * server, which can be older than the sprint's source; an older build writes
 * bibles (tombstones) the newer rules forbid, and its version string alone
 * cannot order two builds of one core version. A lower or missing revision,
 * or an unreadable answer, keeps the bible queue and WARNs (fail closed).
 * Bumped together with the server's BIBLE_RULES_REVISION
 * (src/services/knowledge/bible-rules.ts).
 */
export const REQUIRED_MAINTAINER_BIBLE_RULES = 2;

/**
 * The fleet_build ({version, bible_rules}) out of a kb_capabilities answer,
 * or null when it carries no readable one.
 */
export function fleetBuildOf(caps) {
    const b = caps && typeof caps === 'object' ? caps.fleet_build : null;
    if (!b || typeof b !== 'object' || !Number.isInteger(b.bible_rules)) return null;
    return { version: typeof b.version === 'string' && b.version ? b.version : 'unknown', bibleRules: b.bible_rules };
}

/** One phrase naming a build for a log line. */
export function describeFleetBuild(build) {
    return build ? `${build.version} (bible_rules ${build.bibleRules})` : 'unreadable';
}

/** The first 8 characters of a KB id, for log lines. */
const kbId8 = (id) => String(id).slice(0, 8);

/**
 * One log phrase for kb_import's `withdrawals` result (the merged bible's
 * withdrawn tombstones it applied), or '' when the answer carries none:
 * absent, not an object, or every count zero. Counts per outcome, then the
 * withdrawn ids (first 8 characters).
 */
export function importWithdrawalsLine(w) {
    if (!w || typeof w !== 'object') return '';
    const list = (k) => (Array.isArray(w[k]) ? w[k].filter((id) => typeof id === 'string') : []);
    const sent = typeof w.sent === 'number' ? w.sent : 0;
    const keys = ['withdrawn', 'repromoted', 'already', 'not_found', 'unsupported', 'deferred'];
    if (sent === 0 && keys.every((k) => list(k).length === 0)) return '';
    const counts = [`sent=${sent}`, ...keys.map((k) => `${k}=${list(k).length}`)].join(' ');
    const withdrawn = list('withdrawn');
    return withdrawn.length > 0 ? `${counts}; withdrawn: ${withdrawn.map(kbId8).join(', ')}` : counts;
}

/**
 * The KB route a merged withdrawal needs: after the merge, every importer's
 * kb_import replays the tombstone through it. kb_capabilities lists it for a
 * local SQLite KB and for an http KB server that serves it. A maintainer
 * whose KB does not serve it could never apply a demotion, so it is offered
 * none.
 */
export const KB_WITHDRAW_ROUTE = 'withdraw';

/**
 * Whether an entry may be offered as a demotion candidate. A demotion is a
 * kb_bible_commit withdrawal, which admits a CONFIRMED, non-superseded entry
 * that is not a user-directive (anything else is skipped not_withdrawable),
 * so the reviewer is never offered an id that can only produce a skip:
 *
 *   superseded_at set        -> not offered
 *   type user-directive      -> not offered
 *   confidence != CONFIRMED  -> not offered
 *
 * NOT filtered: `stale` and `flagged_for_review`/`contradiction_of` -- a
 * stale or disputed CONFIRMED entry is exactly the kind most worth
 * re-checking.
 *
 * @param {object} entry
 * @returns {boolean}
 */
export function isDemotableCandidate(entry) {
    if (!entry || typeof entry.id !== 'string' || !entry.id) return false;
    if (entry.confidence !== 'CONFIRMED') return false;
    if (entry.type === 'user-directive') return false;
    if (entry.superseded_at) return false;
    return true;
}

/**
 * D6 in-sprint ping-pong guard: true when `entry` was demoted DURING THIS
 * SPRINT -- i.e. its `demoted_at` (an INFERRED entry's kb_query row carries
 * this when it was ever demoted, per rowToEntry) falls at or after the
 * sprint's start. `since` is the sprint start in ms
 * (createKbWorkClient's sprintStartMs()); when it is null the guard cannot
 * tell "this sprint" from "ever demoted", so it answers false -- the SAME
 * permissive default promotionCandidates' own created_at window filter uses
 * for an unknown sprint start, never a reason to exclude.
 *
 * @param {object} entry
 * @param {number|null} since
 * @returns {boolean}
 */
export function wasDemotedThisSprint(entry, since) {
    if (!entry || typeof entry.demoted_at !== 'string' || since === null) return false;
    const t = Date.parse(entry.demoted_at);
    return Number.isFinite(t) && t >= since;
}

/**
 * D6 in-sprint ping-pong guard: true when EVERY file `basis` (an entry's
 * demoted_basis_hashes snapshot, taken AS THE FILES WERE ON DISK AT DEMOTE
 * TIME) cites still hashes, in `current` (this moment's re-read), to the
 * SAME value -- i.e. nothing the demotion was based on has changed since.
 *
 * NEVER A MATCH -- so the entry stays offered rather than silently
 * ping-ponged out forever on an unprovable basis -- when: `basis` is
 * missing or empty (a legacy row, or one demoted before this snapshot
 * existed); `current` is missing (the disk-hash callback was never wired,
 * or its read failed); or any cited file is absent from `current` (deleted,
 * unreadable, or moved outside the checkout). This mirrors
 * isDemotableCandidate's own "never falsely suppress" rule for an
 * unparseable basis.
 *
 * @param {Record<string,string>|undefined} basis
 * @param {Record<string,string>|undefined} current
 * @returns {boolean}
 */
export function demotionBasisUnchanged(basis, current) {
    const files = basis ? Object.keys(basis) : [];
    if (files.length === 0 || !current) return false;
    return files.every((f) => typeof current[f] === 'string' && current[f] === basis[f]);
}

/** Display label for a member record in log lines. */
function memberLabel(member) {
    return (member && (member.name || member.id)) || 'unknown member';
}

/** The committed bible, relative to the maintainer's checkout root. */
const BIBLE_FILE = '.fleet/kb-canonical.json';

/**
 * kb_bible_commit skip reasons the engine keeps queued: the cause can clear on
 * its own (uncommitted edits, entries captured against commits the maintainer
 * has not pulled yet), so the id is offered again at the next round. Every
 * other reason (not_confirmed_or_unknown, no_source_files, or one this engine
 * does not know) cannot change by retrying and drops the id.
 */
const KB_RETRYABLE_SKIP_REASONS = Object.freeze(new Set(['basis_mismatch']));

/**
 * How many bible-commit rounds in a row an id may be skipped with a retryable
 * reason before it is dropped with a WARN, so a permanently drifted entry
 * cannot sit in the queue forever.
 */
export const KB_BIBLE_SKIP_RETRY_ROUNDS = 3;

/**
 * memberCall error codes that mean the TOOL refused the call (the member was
 * reached and answered). Every other coded error -- a connect failure, a
 * send_files failure, an unparseable remote reply -- means the member could
 * not be reached, so the write stays queued for a later attempt.
 */
const KB_TOOL_REJECTION_CODES = Object.freeze(new Set(['E-TOOL', 'E-USAGE', 'E-ARGS-FILE', 'E-CALL']));

/** True when a thrown memberCall error means the member was unreachable. */
function isUnreachableError(err) {
    return !!(err && typeof err.code === 'string' && err.code.length > 0 && !KB_TOOL_REJECTION_CODES.has(err.code));
}

/**
 * The error codes a remote (http) KB provider throws for a write the server
 * never handled, each with the reason the engine logs:
 *   - E-KB-HTTP-UNREACHABLE: the KB server cannot be reached, or refused the
 *     request before handling it (429, 503);
 *   - E-KB-HTTP-AUTH: the KB server token (a named secret or a literal
 *     token) is missing, expired or refused; the identical write succeeds
 *     once it is fixed.
 * The provider queues nothing, so the engine owns the retry: a write that
 * fails with one of these stays queued for the next flush.
 */
const KB_SERVER_KEEP_CODES = Object.freeze([
    ['E-KB-HTTP-UNREACHABLE', 'KB server unreachable'],
    ['E-KB-HTTP-AUTH', 'KB server token refused'],
]);

/** The keep-queued reason when a kb_* tool's error text carries one of KB_SERVER_KEEP_CODES, else null. */
function kbServerKeepReason(text) {
    if (typeof text !== 'string') return null;
    for (const [code, reason] of KB_SERVER_KEEP_CODES) {
        if (new RegExp(`(^|[^A-Z-])${code}\\b`).test(text)) return reason;
    }
    return null;
}

/** The member name a kb work call names (a member record or a bare name). */
function memberNameOf(member) {
    if (typeof member === 'string') return member;
    return (member && typeof member.name === 'string') ? member.name : null;
}

/**
 * Every KB write for a repository goes through that repository's
 * kb_maintainer (kb-maintainer.mjs), in the maintainer's MEMBER session --
 * never through the member whose dispatch produced it, and never through the
 * orchestrator's own session.
 *
 *   - apply() vets a role's kb_captures / kb_promotions / kb_demotions, then
 *     QUEUES them per repository and flushes that repository's queue.
 *   - A flush runs the existing G-pull (opts.gPull -> git-sync's bracketed
 *     syncMemberBefore) on the maintainer BEFORE the batch, so the
 *     maintainer's checkout holds the files a capture cites and the KB's
 *     basis check passes. A G-pull failure means the maintainer is
 *     unreachable: the batch stays queued and a WARN is logged.
 *   - A maintainer that is mid-dispatch (it is usually also a doer) is BUSY:
 *     its repository's writes stay queued and are applied between its
 *     dispatches, never during one. runner.js reports the dispatch lifecycle
 *     through dispatchStarted()/dispatchEnded(); the end of a dispatch
 *     flushes whatever queued up behind it.
 *   - A capture from a member whose work folder is not a repository has no
 *     maintainer and is dropped with a WARN.
 *   - A write the maintainer cannot be reached for mid-batch is put back at
 *     the head of the queue: nothing is lost and nothing is silently dropped.
 *     The same holds when the maintainer answers but its remote KB server
 *     cannot be reached or refuses the request before handling it
 *     (E-KB-HTTP-UNREACHABLE), or refuses its token (E-KB-HTTP-AUTH): the
 *     http provider queues nothing, so the engine keeps the write and
 *     retries it next flush.
 *
 * The bible commit (commitRound): every promotion the maintainer applied is
 * remembered per repository as a CONFIRMATION, every final-review demotion as
 * a pending WITHDRAWAL and every final-review hold as a pending RESTORE, all
 * awaiting the bible. No kb_demote is ever issued: a demotion is a withdrawn
 * tombstone on the sprint branch's bible, which takes effect for clones only
 * once that branch merges. After each review round (reviewer, final
 * reviewer, harvester) the engine calls commitRound(), which per repository
 * with any of them runs, on the maintainer: G-pull, kb_bible_commit {ids,
 * withdrawals, restore_ids, baseBranch, baseCommit}, G-push -- all three are
 * ALWAYS sent in the same call, so a round makes at most one kb_bible_commit
 * call per repository. baseBranch is the sprint's TARGET BASE branch and
 * baseCommit the base commit the entries were verified against (opts.bibleBase
 * resolves both on the maintainer). A rejected G-push is retried exactly
 * once: abort any in-progress rebase, G-pull onto the new remote tip,
 * kb_bible_commit again with the same load (it merges at entry level, so the
 * concurrent change's entries survive with no manual merge) and G-push
 * again. A second failure keeps the whole load queued for the
 * next round with a WARN. When kb_bible_commit commits nothing
 * (committed:false) the ids leave the queue only once origin is shown to hold
 * the bible (opts.bibleUnpushed): an earlier round's bible commit still
 * unpushed on the maintainer is G-pushed (same retry and reset guards), and
 * an undecidable check keeps the ids queued with a WARN. After a FAIL verdict
 * (seal with confirmationsOnly) confirmations are no longer committed but
 * withdrawals and restores still are; after an aborted sprint (seal) nothing
 * further is committed.
 * An id kb_bible_commit skips with basis_mismatch stays queued and is offered
 * again next round (the mismatch can be transient), for at most
 * opts.bibleSkipRetryRounds (default KB_BIBLE_SKIP_RETRY_ROUNDS) skipped
 * rounds in a row, then is dropped with a WARN naming it and the reason; any
 * other skip reason drops the id at once. A withdrawal or restore always
 * leaves the queue after a successful call, skipped ones included (a skip
 * such as not_withdrawable cannot change by retrying).
 *
 * @param {{
 *   memberCall?: (member: object, name: string, args: object, opts?: { kbMaintainer?: boolean }) => Promise<any>,
 *   maintainers?: object|(() => object),
 *   gPull?: (memberName: string, options?: { resetToRemoteTip?: boolean }) => Promise<any>,
 *   gPush?: (memberName: string) => Promise<any>,
 *   abortRebase?: (memberName: string) => Promise<any>,
 *   bibleBase?: (memberName: string) => Promise<{ baseBranch: string, baseCommit: string }|null>,
 *   canResetCheckout?: (memberName: string, bibleFile: string) => Promise<{ safe: boolean, reason?: string }>,
 *   checkedOutBranch?: (memberName: string) => Promise<{ branch: string|null, sprintBranch: string|null, unreachable?: boolean, error?: string, host?: string }>,
 *   bibleUnpushed?: (memberName: string, bibleFile: string) => Promise<{ unpushed: boolean|null, reason?: string }>,
 *   unpushedOnlyBible?: (memberName: string, bibleFile: string) => Promise<{ onlyBible: boolean, reason?: string }>,
 *   listTools?: (member: object) => Promise<any>,
 *   sprintChangedFiles?: (memberName: string) => Promise<string[]>,
 *   sprintStartMs?: number|(() => number),
 *   bibleSkipRetryRounds?: number,
 *   log?: Function,
 * }} opts
 */
/**
 * memberCall options for a call made AS a repository's kb_maintainer: the
 * session carries the kb_maintainer grant, so the server also serves it
 * kb_promote, kb_resolve_contradiction and kb_reconcile_prefilter (see
 * member-call.mjs).
 */
export const KB_MAINTAINER_CALL = Object.freeze({ kbMaintainer: true });

export function createKbWorkClient(opts = {}) {
    // Adds a logged warning to the run's list (sprint-events.mjs).
    const addWarning = typeof opts.addWarning === 'function' ? opts.addWarning : () => {};
    const warn = (line) => { log(line); addWarning(line); };
    const {
        memberCall, gPull, gPush, abortRebase, bibleBase, canResetCheckout, checkedOutBranch, bibleUnpushed, unpushedOnlyBible,
        // The CUMULATIVE sprint changed-file set (baseBranch...branch) for
        // demotionCandidates() -- (memberName: string) => Promise<string[]>.
        // Demotion candidates are offered at the FINAL review only (a round
        // review gets none), and final review judges the whole sprint diff.
        // Injected because the fetch/fast-forward merge and the git diff are
        // git operations kb.mjs has no access to (every kb_* call here goes
        // through memberCall, never a shell).
        sprintChangedFiles,
        // () => [{ id, count, reasons: string[] }]: the entries a doer or
        // reviewer reported WRONG this sprint through kb_wrong (kb-usage.mjs).
        // Each is added to the final review's demotion candidates for its
        // repository, marked reported wrong with the clipped reasons, subject
        // to the same eligibility rules as every other candidate. The engine
        // never calls kb_demote or kb_feedback for one: a verdict reaches it
        // only through the final review's kb_demotions / kb_holds.
        reportedWrong,
        // (member: object) => Promise<tools/list result> on that member's
        // session: the first half of the withdrawal feature detection (the
        // session must list KB_CAPABILITIES_TOOL; the second half is that
        // tool's `routes` answer, see withdrawalSupportGap). A local member
        // is read the same way: it is served by the separately running local
        // apra-fleet server, which can be an older build than this engine.
        listTools,
        // (memberName: string) => Promise<object[]>: the entries an EARLIER
        // final review on this branch withdrew (a withdrawn tombstone the
        // sprint branch's bible carries and the base branch's does not), each
        // shaped like a candidate row with withdrawn_on_branch: true. The
        // checkout bible view no longer holds a withdrawn entry, so without
        // this a relaunched sprint could never hold (restore) one. Injected
        // because reading the committed bibles is a git operation. Its
        // `.read` variant, when present, answers { ok, rows, error } and is
        // what the offer and the PR body use (the plain read answers [] on
        // a failed read).
        branchWithdrawals,
        // (memberName, baseCommit) => Promise<Set<string>|null>: the entry ids
        // the bible at `baseCommit` carries (null: unreadable -> withdrawals kept).
        baseBibleIds,
        // (memberName, ids) => Promise<{ ok, rows, error? }>: the entries the
        // sprint branch's committed bible (HEAD on the maintainer) carries for
        // `ids`. A kb_wrong id the candidate reads did not return (another
        // member's entry citing no changed file) is looked up here, so a
        // report reaches the final review whoever captured the entry.
        bibleEntriesById,
        // D6 in-sprint ping-pong guard's disk-hash read --
        // (memberName: string, files: string[]) => Promise<Record<string, string>>,
        // the CURRENT sha256 of each file in `files` on `memberName`'s own
        // checkout (absent files are simply missing from the result, never a
        // fabricated hash). Injected for the same reason sprintChangedFiles is:
        // kb.mjs has no shell/fs access of its own, and this is the one disk
        // fact kb_query cannot answer -- demoted_basis_hashes (surfaced on an
        // INFERRED entry's kb_query row) is a demote-TIME snapshot, not a live
        // one. MUST hash the SAME way SqliteProvider's demoteBasisHashes does
        // (plain sha256 of the raw bytes) so the two sides compare like for
        // like; see promotionCandidates' guard below. Optional: when not
        // wired, the guard degrades to "never exclude" (see
        // demotionBasisUnchanged), never to a failed or wrongly-filtered read.
        currentFileHashes,
        log = () => {},
    } = opts;
    /** The sprint's start time (ms since epoch) from the sprint state, or null when unknown. */
    const sprintStartMs = () => {
        const v = typeof opts.sprintStartMs === 'function' ? opts.sprintStartMs() : opts.sprintStartMs;
        return (typeof v === 'number' && Number.isFinite(v)) ? v : null;
    };
    const active = typeof memberCall === 'function';
    // Reviewer demotion loop switch (sprint arg kb_demotion_loop, CLI
    // --kb-demotion-loop): 'on' (default when absent) or 'off'. Any other value
    // fails loudly rather than silently falling back to a default.
    const demotionLoopSetting = opts.demotionLoop === undefined ? 'on' : opts.demotionLoop;
    if (demotionLoopSetting !== 'on' && demotionLoopSetting !== 'off') {
        throw new Error(`[kb-work] Invalid demotionLoop ${JSON.stringify(demotionLoopSetting)}: must be 'on' (default) or 'off'.`);
    }
    const demotionLoopOn = demotionLoopSetting === 'on';

    /** The kb_maintainer selector (createKbMaintainerSelector), or null. */
    function selector() {
        const m = typeof opts.maintainers === 'function' ? opts.maintainers() : opts.maintainers;
        return (m && typeof m.maintainerForMember === 'function') ? m : null;
    }

    /** repo -> queued writes, oldest first: { kind, role, payload }. */
    const queues = new Map();
    /** repo -> Set of candidate ids the latest promotionCandidates() call offered. */
    const offeredCandidates = new Map();
    /** repo -> Set of candidate ids the latest demotionCandidates() call offered. */
    const offeredDemotions = new Map();
    /**
     * Repositories whose FINAL review demotion offer is open: demotionCandidates
     * ran for them (even when it offered nothing) and apply() has not yet
     * recorded that review's verdicts. kb_demotions/kb_holds from a review
     * with no open offer (a round review) are logged and dropped.
     */
    const demotionOfferOpen = new Set();
    /**
     * repo -> (demotable id -> title) of the open HARVEST review offer
     * (harvestCandidates). While it is open the harvester may judge the
     * entries it was offered; apply() closes it. Without one the harvester
     * judges nothing, exactly like any other non-reviewer role.
     */
    const harvestOffers = new Map();
    /** CONFIRMED ids the harvest review was offered, and those it demoted (the PR body KB report). */
    const harvestVerdicts = { offered: new Set(), demoted: new Set() };
    /** Harvest review writes that landed in the KB: [{ kind, id, title, reason }] (the PR body). */
    const harvestWrites = [];
    /** repo -> the final review's demotion verdicts: { offered, demoted, held, noVerdict } (id lists). */
    const demotionVerdicts = new Map();
    /**
     * The per-offering record: repo -> { offered: Set<id>, verdicts: Map<id, verdict> }
     * where verdict is demote | holds | none | refused:<why>. It is never
     * cleared by a later offer, and it is the caller's own Map when
     * opts.offeringRecord is given (the engine keeps one in its run context),
     * so a client rebuilt after a resume keeps what an earlier one offered.
     */
    const offeringRecord = opts.offeringRecord instanceof Map ? opts.offeringRecord : new Map();
    const recordFor = (repo) => {
        if (!offeringRecord.has(repo)) offeringRecord.set(repo, { offered: new Set(), verdicts: new Map() });
        return offeringRecord.get(repo);
    };
    // Extra per-offering detail the PR body reads: titles, demote reasons, ids
    // that restore an earlier withdrawal, and -- from kb_bible_commit's own
    // answer -- the withdrawals it admitted or did not, and the ids it restored.
    const detailFor = (rec) => (rec.detail ||= {
        titles: new Map(), notes: new Map(), restorable: new Set(), branchRows: new Map(),
        admitted: new Set(), notAdmitted: new Set(), restoredDone: new Set(),
    });
    /** repo -> tail of the serialized flush chain for that repository. */
    const flushChains = new Map();
    /** member name -> open dispatch count (nested brackets count once each). */
    const busy = new Map();
    /** member name -> the write currently in flight to it, if any. */
    const inFlight = new Map();
    /** repo -> (id -> file hashes it was judged against): promotions the KB server deferred this sprint. */
    const deferredBasis = new Map();
    /** repo -> ids the maintainer CONFIRMED that are not yet in a pushed bible commit (insertion order). */
    const confirmations = new Map();
    /**
     * repo -> (id -> {id, note, evidence_files}): the final review's
     * demotions, recorded as kb_bible_commit `withdrawals` (a withdrawn
     * tombstone on the sprint branch, which takes effect only if the branch
     * merges), not yet in a pushed bible commit. No kb_demote is ever issued.
     */
    const withdrawalsPending = new Map();
    /**
     * repo -> ids the final review HELD: sent as kb_bible_commit
     * `restore_ids`, which lifts a withdrawn tombstone this branch added
     * earlier (a no-op for any other id). Not yet in a pushed bible commit.
     */
    const restoresPending = new Map();
    /**
     * repo -> ids kb_bible_commit restored in a LOCAL commit on the maintainer
     * whose G-push did not land (they stay in restoresPending). A branch push
     * from that checkout later (the publish push) can still land the commit:
     * settlePublishedRestores() then clears them.
     */
    const localRestores = new Map();
    /** Capture lint rule -> captures it refused this sprint (the PR body KB section). */
    const captureLintRefusals = new Map();
    /** Ids withdrawn this sprint (queued or committed): excluded from every later knowledge block. */
    const withdrawnIds = new Set();
    /** repo -> (id -> rounds in a row kb_bible_commit skipped it with a retryable reason). */
    const skipRounds = new Map();
    const skipRetryRounds = Number.isInteger(opts.bibleSkipRetryRounds) && opts.bibleSkipRetryRounds > 0
        ? opts.bibleSkipRetryRounds
        : KB_BIBLE_SKIP_RETRY_ROUNDS;
    /**
     * repo -> (id -> { id, changed_files: [{path, reason}] }): CONFIRMED ids
     * kb_bible_commit skipped with basis_mismatch, awaiting a reviewer's
     * re-verification. Each is offered to the next reviewer next to the
     * promotion candidates (promotionCandidates); a CONFIRM re-promotes it on
     * the maintainer (kb_promote re-stamps the basis at HEAD) and the next
     * bible commit merges it, a refusal drops it (dropFromBible).
     */
    const reverifyPending = new Map();
    /** repo -> Set of re-verification ids the latest promotionCandidates() call offered. */
    const offeredReverify = new Map();
    /**
     * repo -> ids this sprint's bible commits merged (added or replaced on
     * the sprint branch). recheckSprintBible() re-checks exactly these at the
     * final head; a refused or unverifiable one is withdrawn from the branch
     * bible so the branch never carries it with a drifted basis.
     */
    const sprintMerged = new Map();
    /** id -> { title, summary, source_files } from the candidate reads, for the re-verification block. */
    const entryDetails = new Map();
    /** Confirmations dropped from the bible this sprint: [{ repo, id, why, changed_files, maintainer, withdrawn }]. */
    const droppedFromBible = [];
    /** Repositories a drop queued a withdrawal for during a bible commit: commitRound commits them again at once. */
    const dropWithdrawalRepos = new Set();
    /**
     * Repositories whose maintainer may hold bible retirements not yet in a
     * bible commit: a kb_invalidate discard was applied there since the last
     * successful kb_bible_commit. kb_bible_commit removes superseded and
     * invalidated entries at every call, so such a repository gets a call
     * (with ids [] when nothing is confirmed) even in a round that promoted
     * nothing.
     */
    const retirements = new Set();
    /** Why EVERY bible commit was sealed (an aborted sprint), or null while open. */
    let sealedReason = null;
    /**
     * Why CONFIRMATIONS were sealed (a FAIL verdict), or null. Withdrawals and
     * restores still commit after this: they are merge-gated (a FAIL sprint
     * branch that never merges carries them nowhere).
     */
    let confirmationsSealedReason = null;

    const isBusy = (memberName) => (busy.get(memberName) || 0) > 0;

    /** Best-effort JSON out of an MCP result (string, content-block, or plain object). */
    function parseResult(result) {
        if (typeof result === 'string') { try { return JSON.parse(result); } catch { return null; } }
        if (result && Array.isArray(result.content) && result.content[0] && typeof result.content[0].text === 'string') {
            try { return JSON.parse(result.content[0].text); } catch { return null; }
        }
        return (result && typeof result === 'object') ? result : null;
    }

    /**
     * The maintainer selection ({repo, member, record}) KB writes produced by
     * `memberName` go to, or null. A member whose own work folder is not a
     * repository has none.
     */
    function maintainerFor(memberName) {
        const sel = selector();
        if (!sel || !memberName) return null;
        const m = sel.maintainerForMember(memberName);
        return (m && m.member && m.record) ? m : null;
    }

    /**
     * The maintainer a REVIEWER's candidates come from and its CONFIRM/DISCARD
     * judgements go to: the reviewer's own repository's maintainer, or -- for
     * a reviewer whose work folder is not a checkout -- the sprint's only
     * maintainer when exactly one repository has one.
     */
    function reviewMaintainerFor(memberName) {
        if (!memberName) return null;
        const own = maintainerFor(memberName);
        if (own) return own;
        const sel = selector();
        if (!sel || typeof sel.maintainers !== 'function' || typeof sel.getKbMaintainer !== 'function') return null;
        const repos = [...sel.maintainers()].filter(([, m]) => m && m.member).map(([repo]) => repo);
        if (repos.length !== 1) return null;
        const m = sel.getKbMaintainer(repos[0]);
        return (m && m.member && m.record) ? m : null;
    }

    /**
     * The record knowledge reads run as: the repository kb_maintainer of
     * `member`'s repository (see reviewMaintainerFor). Without a selector at
     * all (unit-test seam) the member itself, when it is a record.
     */
    function readTarget(member) {
        const sel = selector();
        if (!sel) return (member && typeof member === 'object' && member.id) ? member : null;
        const m = reviewMaintainerFor(memberNameOf(member));
        return m ? m.record : null;
    }

    /** kb_query on the target: CONFIRMED, undisputed entries (direct hits, then graph-related). */
    async function queryEntries(record, query) {
        try {
            const res = await memberCall(record, 'kb_query', {
                query,
                limit: KB_MAX_KNOWLEDGE_ENTRIES,
                expand_related: true,
                confidence: ['CONFIRMED'],
                exclude_disputed: true,
            });
            // apra-fleet-23c: a tool-level failure RESOLVES with {isError:true}
            // rather than throwing; log it instead of reading it as "no hits".
            if (isToolError(res)) {
                log(`[kb-work] kb_query rejected for ${memberLabel(record)} (non-fatal): ${toolErrorText(res)}`);
                return [];
            }
            const parsed = parseResult(res);
            if (!parsed) return [];
            const hits = Array.isArray(parsed.l1_results) ? parsed.l1_results : [];
            const related = Array.isArray(parsed.related_claims) ? parsed.related_claims : [];
            const seen = new Set();
            const out = [];
            for (const e of hits) {
                if (typeof e?.id !== 'string' || !isInjectableKbEntry(e) || seen.has(e.id)) continue;
                seen.add(e.id);
                out.push(e);
            }
            // Related claims sit BELOW every direct hit and carry a marker.
            for (const e of related) {
                if (typeof e?.id !== 'string' || !isInjectableKbEntry(e) || seen.has(e.id)) continue;
                seen.add(e.id);
                out.push({ ...e, via: 'kb-graph' });
            }
            return out.slice(0, KB_MAX_KNOWLEDGE_ENTRIES);
        } catch (err) {
            log(`[kb-work] kb_query failed for ${memberLabel(record)} (non-fatal): ${err.message}`);
            return [];
        }
    }

    /** kb_session_prime with the role's hints; only injectable entries survive. */
    async function primeEntries(record, hintSymbols, hintModules) {
        try {
            const res = await memberCall(record, 'kb_session_prime', {
                ...(hintSymbols.length > 0 ? { hint_symbols: hintSymbols } : {}),
                ...(hintModules.length > 0 ? { hint_modules: hintModules } : {}),
                confidence: ['CONFIRMED'],
            });
            if (isToolError(res)) {
                log(`[kb-work] kb_session_prime rejected for ${memberLabel(record)} (non-fatal): ${toolErrorText(res)}`);
                return [];
            }
            const parsed = parseResult(res);
            const top = parsed && Array.isArray(parsed.top_entries) ? parsed.top_entries : [];
            return top.filter((e) => typeof e?.id === 'string' && isInjectableKbEntry(e)).slice(0, KB_MAX_KNOWLEDGE_ENTRIES);
        } catch (err) {
            log(`[kb-work] kb_session_prime failed for ${memberLabel(record)} (non-fatal): ${err.message}`);
            return [];
        }
    }

    let warnedPending = false;
    const zeroCounts = () => ({ captured: 0, promoted: 0, discarded: 0, demoted: 0 });

    const OPS = {
        capture: {
            tool: 'kb_capture',
            args: (p) => ({ ...p }),
            subject: (p) => `"${p.title}"`,
            counter: 'captured',
        },
        promote: {
            tool: 'kb_promote',
            args: (p) => ({ id: p.id, reason: p.reason }),
            subject: (p) => p.id,
            counter: 'promoted',
            // A 2xx is not by itself a promotion: count and queue a
            // confirmation only for a real move to CONFIRMED. Reads only the
            // contract fields {id, previous_confidence, new_confidence}.
            accept: (p, res) => {
                const parsed = parseResult(res);
                if (parsed && typeof parsed === 'object') {
                    // A remote KB server may accept a promote but defer the
                    // tier change (deferred: true, previous === new): it is
                    // neither a promotion nor a failure. Counted separately,
                    // never queued as a confirmation, and not retried.
                    if (parsed.deferred === true) {
                        const why = typeof parsed.deferred_reason === 'string' && parsed.deferred_reason ? ` (${parsed.deferred_reason})` : '';
                        log(`[kb-work] kb_promote: ${p.id} deferred by the KB server${why} (${parsed.previous_confidence} -> ${parsed.new_confidence}); not counted as promoted`);
                        return 'deferred';
                    }
                    // A re-verification CONFIRM promotes an entry that is
                    // already CONFIRMED: kb_promote re-stamps its basis at
                    // HEAD (rebased: true) or finds it matching already.
                    // Either way the id goes back on the bible queue.
                    if (p.reverify === true && parsed.new_confidence === 'CONFIRMED') {
                        log(`[kb-work] kb_promote: ${p.id} re-verified${parsed.rebased === true ? ' -- basis re-stamped at HEAD' : ''}; queued for the next bible commit`);
                        return true;
                    }
                    if (parsed.new_confidence === 'CONFIRMED' && parsed.previous_confidence !== 'CONFIRMED') return true;
                    log(`[kb-work] kb_promote: ${p.id} not promoted (${parsed.previous_confidence} -> ${parsed.new_confidence})`
                        + `${parsed.new_confidence !== 'CONFIRMED' && parsed.previous_confidence === parsed.new_confidence ? ' -- the KB kept the tier and gave no reason' : ''}`);
                    return false;
                }
                log(`[kb-work] kb_promote: ${p.id} not promoted (unparseable result)`);
                return false;
            },
        },
        discard: {
            tool: 'kb_invalidate',
            args: (p) => ({ ids: [p.id] }),
            subject: (p) => p.id,
            counter: 'discarded',
            // kb_invalidate {ids} answers {discarded, not_found,
            // already_discarded}. Every candidate is maintainer-tagged by
            // construction, so a not-found means the entry is gone: logged,
            // non-fatal, and not counted as a discard.
            accept: (p, res) => {
                const parsed = parseResult(res);
                if (parsed && Array.isArray(parsed.not_found) && parsed.not_found.includes(p.id)) {
                    log(`[kb-work] kb_invalidate: entry ${p.id} not found on the maintainer -- already gone (non-fatal)`);
                    return false;
                }
                if (parsed && Array.isArray(parsed.refused) && parsed.refused.includes(p.id)) {
                    log(`[kb-work] kb_invalidate: the KB refused to discard ${p.id} -- not counted (non-fatal)`);
                    return false;
                }
                if (parsed && Array.isArray(parsed.unconfirmed) && parsed.unconfirmed.includes(p.id)) {
                    log(`[kb-work] kb_invalidate: the KB server did not confirm discarding ${p.id} (it reported ${parsed.server_invalidated ?? 0} invalidated) -- not counted (non-fatal)`);
                    return false;
                }
                if (parsed && Array.isArray(parsed.already_discarded) && parsed.already_discarded.includes(p.id)) {
                    log(`[kb-work] kb_invalidate: entry ${p.id} was already discarded (non-fatal)`);
                    return false;
                }
                return true;
            },
        },
    };

    /**
     * Remember promotions the KB server accepted but deferred, with the hashes
     * of the files each one was judged against: until one of those changes the
     * judgement stands, so the entry is not offered again (promotionCandidates).
     */
    async function recordDeferred(repo, maintainer, ids) {
        const filesOf = (id) => (entryDetails.get(id) || {}).source_files || [];
        const files = [...new Set(ids.flatMap(filesOf))];
        let current = {};
        if (files.length > 0 && typeof currentFileHashes === 'function') {
            try {
                current = (await currentFileHashes(maintainer, files)) || {};
            } catch (err) {
                log(`[kb-work] could not hash the files of ${ids.length} deferred promotion(s) for ${repo} (non-fatal): ${errText(err)}`);
            }
        }
        if (!deferredBasis.has(repo)) deferredBasis.set(repo, new Map());
        for (const id of ids) {
            deferredBasis.get(repo).set(id, Object.fromEntries(filesOf(id).filter((f) => typeof current[f] === 'string').map((f) => [f, current[f]])));
        }
    }

    /**
     * Apply one repository's queue in the maintainer's session. Never throws.
     * @returns {Promise<{captured: number, promoted: number, discarded: number}>}
     */
    async function flushRepo(repo) {
        const counts = zeroCounts();
        const queue = queues.get(repo);
        if (!queue || queue.length === 0) return counts;
        const sel = selector();
        const target = sel && typeof sel.getKbMaintainer === 'function' ? sel.getKbMaintainer(repo) : null;
        if (!target || !target.record) {
            log(`[kb-work] WARN: repository ${repo} has no kb_maintainer -- ${queue.length} KB write(s) stay queued`);
            return counts;
        }
        const maintainer = target.member;
        if (isBusy(maintainer)) {
            log(`[kb-work] maintainer '${maintainer}' is mid-dispatch -- ${queue.length} KB write(s) for ${repo} stay queued until its dispatch ends`);
            return counts;
        }
        // G-pull BEFORE every batch: the maintainer's checkout must hold the
        // files the queued captures cite before kb_capture's basis check runs.
        if (typeof gPull === 'function') {
            // Same sprint-branch guard as the bible commit path: a pull on any
            // other branch would move that branch, so nothing runs there.
            if (!(await onSprintBranch(maintainer, repo, queue.length, 'KB write'))) return counts;
            // Register the pull in inFlight so dispatchStarted() waits it out
            // instead of running its own G-pull concurrently on the same checkout.
            const pull = Promise.resolve().then(() => gPull(maintainer));
            inFlight.set(maintainer, pull.then(() => {}, () => {}));
            try {
                await pull;
            } catch (err) {
                log(`[kb-work] WARN: G-pull on maintainer '${maintainer}' failed (${err && err.message ? err.message : String(err)}) -- maintainer unreachable; ${queue.length} KB write(s) for ${repo} stay queued`);
                return counts;
            } finally {
                inFlight.delete(maintainer);
            }
        }
        const batch = queue.splice(0, queue.length);
        const deferredNow = [];
        // The KB server (not the maintainer) cannot be reached or refused the
        // token: this write and every one behind it go back to the head of the
        // queue for the next flush.
        const keepForServer = (i, spec, op, text, reason) => {
            queue.unshift(...batch.slice(i));
            log(`[kb-work] WARN: ${reason} during ${spec.tool} for ${spec.subject(op.payload)} on maintainer '${maintainer}' (${text}) -- ${batch.length - i} KB write(s) for ${repo} stay queued`);
        };
        for (let i = 0; i < batch.length; i++) {
            const op = batch[i];
            if (isBusy(maintainer)) {
                // A dispatch started on the maintainer while this batch ran:
                // no write may land during it.
                queue.unshift(...batch.slice(i));
                log(`[kb-work] maintainer '${maintainer}' started a dispatch -- ${batch.length - i} KB write(s) for ${repo} stay queued until it ends`);
                break;
            }
            const spec = OPS[op.kind];
            // AS the kb_maintainer: the grant is what lets the session see
            // kb_promote (no other member session is served it).
            const call = memberCall(target.record, spec.tool, spec.args(op.payload), KB_MAINTAINER_CALL);
            inFlight.set(maintainer, call.then(() => {}, () => {}));
            let res;
            try {
                res = await call;
            } catch (err) {
                if (err && err.code === E_MEMBER_FLEET_TOO_OLD) {
                    // The maintainer's install cannot open the kb_maintainer
                    // grant: nothing in this batch can land until it is
                    // upgraded, so all of it stays queued.
                    queue.unshift(...batch.slice(i));
                    log(`[kb-work] WARNING: maintainer '${maintainer}' cannot run ${spec.tool}: ${err.message} -- ${batch.length - i} KB write(s) for ${repo} stay queued`);
                    break;
                }
                if (isUnreachableError(err)) {
                    queue.unshift(...batch.slice(i));
                    log(`[kb-work] WARN: maintainer '${maintainer}' unreachable during ${spec.tool} for ${spec.subject(op.payload)} (${err.message}) -- ${batch.length - i} KB write(s) for ${repo} stay queued`);
                    break;
                }
                const thrownReason = kbServerKeepReason(err && err.message);
                if (thrownReason) {
                    keepForServer(i, spec, op, err.message, thrownReason);
                    break;
                }
                log(`[kb-work] ${spec.tool} failed for ${spec.subject(op.payload)} (non-fatal): ${err && err.message ? err.message : String(err)}`);
                continue;
            } finally {
                inFlight.delete(maintainer);
            }
            // apra-fleet-23c: an MCP client RESOLVES with {isError:true} on a
            // tool-level failure rather than throwing, so a non-throwing call
            // is not by itself a success.
            if (isToolError(res)) {
                const text = toolErrorText(res);
                const resultReason = kbServerKeepReason(text);
                if (resultReason) {
                    keepForServer(i, spec, op, text, resultReason);
                    break;
                }
                log(`[kb-work] ${spec.tool} rejected for ${spec.subject(op.payload)} (non-fatal): ${text}`);
                continue;
            }
            const verdict = typeof spec.accept === 'function' ? spec.accept(op.payload, res) : true;
            if (verdict === 'deferred') {
                counts.deferred = (counts.deferred || 0) + 1; // key present only when a reply was deferred
                deferredNow.push(op.payload.id);
                continue;
            }
            if (!verdict) continue;
            counts[spec.counter]++;
            if (op.role === ROLE_HARVESTER && op.kind !== 'capture') {
                harvestWrites.push({ kind: op.kind, id: op.payload.id, title: (entryDetails.get(op.payload.id) || {}).title || '', reason: op.payload.reason });
            }
            if (op.kind === 'discard') retirements.add(repo);
            if (op.kind === 'promote') {
                if (!confirmations.has(repo)) confirmations.set(repo, new Set());
                confirmations.get(repo).add(op.payload.id);
                if (op.payload.reverify === true) {
                    // A fresh basis: the retry bound starts over, and the id
                    // is no longer awaiting re-verification (a new skip at
                    // the next bible commit offers it again).
                    const pendingRe = reverifyPending.get(repo);
                    if (pendingRe) pendingRe.delete(op.payload.id);
                    const rounds = skipRounds.get(repo);
                    if (rounds) rounds.delete(op.payload.id);
                }
            }
        }
        if (deferredNow.length > 0) await recordDeferred(repo, maintainer, deferredNow);
        if (counts.captured || counts.promoted || counts.discarded || counts.deferred) {
            log(`[kb-work] maintainer '${maintainer}' (${repo}): captured ${counts.captured}, promoted ${counts.promoted}, discarded ${counts.discarded}${counts.deferred ? `, deferred ${counts.deferred}` : ''}`);
        }
        return counts;
    }

    /**
     * Serialize every maintainer operation per repository (queue flushes and
     * bible commits) so two never interleave on one checkout.
     */
    function serialize(repo, fn) {
        const prev = flushChains.get(repo) || Promise.resolve();
        const next = prev.then(fn, fn);
        flushChains.set(repo, next.then(() => {}, () => {}));
        return next;
    }

    function flush(repo) {
        return serialize(repo, () => flushRepo(repo));
    }

    const errText = (err) => (err && err.message ? err.message : String(err));

    /**
     * Log-message phrase for (confirmations, withdrawals, restores) counts,
     * IDENTICAL to the "N confirmation(s)" wording when there are no
     * withdrawals or restores, so every confirmation-only log line reads as
     * it always has.
     */
    const describeCounts = (n, w = 0, r = 0) => {
        const parts = [];
        if (n > 0 || (w === 0 && r === 0)) parts.push(`${n} confirmation(s)`);
        if (w > 0) parts.push(`${w} withdrawal(s)`);
        if (r > 0) parts.push(`${r} restore(s)`);
        return parts.join(' and ');
    };
    /** " (restored: <id8>, ...)" for a bible commit log line, or '' when nothing was restored. */
    const restoredIdList = (ids) => (ids && ids.length > 0 ? ` (restored: ${ids.map(kbId8).join(', ')})` : '');
    /** How many ids a bible-commit load ({ ids, withdrawals, restoreIds }) carries. */
    const loadSize = (l) => l.ids.length + l.withdrawals.length + l.restoreIds.length;

    /**
     * What a bible commit carries, for its log lines: the confirmations,
     * withdrawals and restores, or -- for a removal-only call (none of them)
     * -- the pending bible removals.
     */
    const bibleLoad = (l) => (loadSize(l) > 0
        ? describeCounts(l.ids.length, l.withdrawals.length, l.restoreIds.length)
        : 'the pending bible removal(s)');
    /** onSprintBranch for a bible commit carrying load `l` (see bibleLoad). */
    const bibleOnSprintBranch = (maintainer, repo, l) => (loadSize(l) > 0
        ? onSprintBranch(maintainer, repo, loadSize(l))
        : onSprintBranch(maintainer, repo, 'the', 'pending bible removal'));

    /**
     * One kb_bible_commit attempt on the maintainer: G-pull, resolve the
     * base, kb_bible_commit, then G-push when a commit was made. Returns
     * { ok: true, result } or { ok: false, stage, error } -- never throws.
     * `resetToRemoteTip` is the retry's G-pull: after a rejected push the
     * maintainer holds a local bible commit the remote tip does not, so a
     * fast-forward pull would fail by construction; kb_bible_commit re-merges
     * the same ids at entry level on top of the new tip instead.
     *
     * `load` is { ids, withdrawals, restoreIds }: this round's confirmations,
     * the final review's withdrawals and its restores, all in the SAME
     * kb_bible_commit call -- never two.
     */
    async function bibleAttempt(target, repo, load, { resetToRemoteTip = false } = {}) {
        const maintainer = target.member;
        if (!(await bibleOnSprintBranch(maintainer, repo, load))) return { ok: false, stage: 'branch check', error: 'the maintainer is not on the sprint branch', branchBlocked: true };
        // A reset drops the local commit that held an earlier restore.
        if (resetToRemoteTip) localRestores.delete(repo);
        try {
            await gPull(maintainer, resetToRemoteTip ? { resetToRemoteTip: true } : {});
        } catch (err) {
            return { ok: false, stage: 'G-pull', error: errText(err) };
        }
        let base;
        try {
            base = await bibleBase(maintainer);
        } catch (err) {
            return { ok: false, stage: 'base resolution', error: errText(err) };
        }
        if (!base || typeof base.baseBranch !== 'string' || !base.baseBranch || typeof base.baseCommit !== 'string' || !base.baseCommit) {
            return { ok: false, stage: 'base resolution', error: 'the base branch or base commit could not be resolved on the maintainer' };
        }
        if (!(await bibleOnSprintBranch(maintainer, repo, load))) return { ok: false, stage: 'branch check', error: 'the maintainer is not on the sprint branch', branchBlocked: true };
        let res;
        try {
            res = await memberCall(target.record, 'kb_bible_commit', {
                ids: load.ids,
                ...(load.withdrawals.length > 0 ? { withdrawals: load.withdrawals } : {}),
                ...(load.restoreIds.length > 0 ? { restore_ids: load.restoreIds } : {}),
                baseBranch: base.baseBranch,
                baseCommit: base.baseCommit,
            }, KB_MAINTAINER_CALL);
        } catch (err) {
            return { ok: false, stage: 'kb_bible_commit', error: errText(err), fleetTooOld: !!(err && err.code === E_MEMBER_FLEET_TOO_OLD) };
        }
        if (isToolError(res)) return { ok: false, stage: 'kb_bible_commit', error: toolErrorText(res) };
        const result = parseResult(res) || {};
        const restoredLocally = Array.isArray(result.restored) ? result.restored.filter((id) => typeof id === 'string') : [];
        if (restoredLocally.length > 0) localRestores.set(repo, new Set(restoredLocally));
        else localRestores.delete(repo);
        // The tool skipped the entry merge (the project KB is remote and has
        // no bible entries to commit). With no withdrawal or restore in the
        // call nothing was written, so there is nothing to check or push.
        // With one, the tool still wrote (and committed) the tombstone half of
        // the bible, which must be published like any bible commit.
        const bibleSkipped = result.bible_skipped === true;
        if (bibleSkipped && load.withdrawals.length + load.restoreIds.length === 0) return { ok: true, result, pushed: false, bibleSkipped: true };
        // Nothing committed (every id skipped, or the entry set unchanged).
        // That alone does not mean the entries are published: an earlier
        // round's bible commit may still sit unpushed on the maintainer (its
        // G-push was rejected and the reset onto the remote tip was refused to
        // protect unrelated local work). Only origin decides: when it already
        // holds the checkout's bible there is nothing to push; when a local
        // commit holds it, push that commit; otherwise (or when it cannot be
        // established) the ids stay queued.
        if (result.committed === false) {
            const where = await bibleOnOrigin(maintainer);
            if (where.unpushed === false) return { ok: true, result, pushed: false, bibleSkipped };
            if (where.unpushed !== true) return { ok: false, stage: 'publication check', error: where.reason || 'whether origin holds the bible could not be established' };
            log(`[kb-work] kb_bible_commit made no new commit on maintainer '${maintainer}', but an earlier bible commit is not on origin yet -- pushing it`);
        }
        if (!(await bibleOnSprintBranch(maintainer, repo, load))) return { ok: false, stage: 'branch check', error: 'the maintainer is not on the sprint branch', branchBlocked: true };
        // A bible push must publish the bible commit(s) only: never a doer
        // commit that sits unpushed underneath them. Without an injected
        // probe the push is allowed.
        if (typeof unpushedOnlyBible === 'function') {
            let verdict;
            try { verdict = await unpushedOnlyBible(maintainer, BIBLE_FILE); } catch (err) { verdict = { onlyBible: false, reason: errText(err) }; }
            if (!verdict || verdict.onlyBible !== true) {
                log(`[kb-work] WARN: not pushing the bible commit from maintainer '${maintainer}' (${repo}): ${(verdict && verdict.reason) || 'unknown'} -- a bible push must not publish other commits; ${bibleLoad(load)} stay queued for the next round`);
                return { ok: false, stage: 'push guard', error: (verdict && verdict.reason) || 'unpushed non-bible commits', branchBlocked: true };
            }
        }
        try {
            await gPush(maintainer);
        } catch (err) {
            return { ok: false, stage: 'G-push', error: errText(err) };
        }
        localRestores.delete(repo);
        return { ok: true, result, pushed: true, bibleSkipped };
    }

    /**
     * Whether origin's sprint branch already holds the maintainer checkout's
     * bible, through the injected bibleUnpushed probe. Resolves
     * { unpushed: false } when it does, { unpushed: true } when a local-only
     * commit holds the bible, or { unpushed: null, reason } when that cannot
     * be established (no probe wired, a git failure, a bible change that is
     * not committed) -- never assumes published. Never throws.
     */
    async function bibleOnOrigin(maintainer) {
        if (typeof bibleUnpushed !== 'function') return { unpushed: null, reason: 'no publication check is wired for the bible commit' };
        let r;
        try { r = await bibleUnpushed(maintainer, BIBLE_FILE); } catch (err) { return { unpushed: null, reason: errText(err) }; }
        if (r && (r.unpushed === true || r.unpushed === false)) return { unpushed: r.unpushed };
        return { unpushed: null, reason: (r && r.reason) || 'the publication check returned no answer' };
    }

    /**
     * True when a hard reset onto the remote tip would drop nothing but the
     * bible commit. When it would drop anything else (or that cannot be
     * established), logs a WARN and returns false -- the caller keeps the ids
     * queued and does not reset. Without an injected guard the reset is allowed.
     */
    async function resetIsSafe(maintainer, repo) {
        if (typeof canResetCheckout !== 'function') return true;
        let verdict;
        try { verdict = await canResetCheckout(maintainer, BIBLE_FILE); } catch (err) { verdict = { safe: false, reason: errText(err) }; }
        if (verdict && verdict.safe) return true;
        log(`[kb-work] WARN: not resetting maintainer '${maintainer}' (${repo}) onto the remote tip: ${(verdict && verdict.reason) || 'unknown'} -- unrelated local work was preserved; the bible confirmations stay queued for the next round`);
        return false;
    }

    /**
     * The shared "what was found" text for a maintainer whose checked-out
     * branch is not the sprint branch, so the bible-commit guard WARN and the
     * PR-body KB section cannot drift. the first argument is checkedOutBranch's answer (or
     * null), readError is a thrown error's text. Returns { unreachable, text }:
     * an unreachable maintainer is named as unreachable (member, host when
     * known, error) and never as an unreadable branch.
     */
    function describeBranchRead(maintainer, r, readError) {
        const found = r && typeof r.branch === 'string' && r.branch ? r.branch : null;
        if (found) return { unreachable: false, text: `'${found}'` };
        const detail = (r && typeof r.error === 'string' && r.error) || readError || '';
        if (readError || (r && r.unreachable === true)) {
            const host = r && typeof r.host === 'string' && r.host ? `${r.host}: ` : '';
            return { unreachable: true, text: `could not be reached (${host}${detail || 'the command failed'})` };
        }
        return { unreachable: false, text: `an unreadable branch${detail ? ` (${detail})` : ''}` };
    }

    /**
     * True when the maintainer's checked-out branch is the sprint branch.
     * Checked before the first G-pull of a bible commit and before every
     * reset onto the remote tip, so no pull, reset --hard, commit or push
     * ever runs on any other branch. When the branch differs (or cannot be
     * read), logs a WARN naming the maintainer and both branches and returns
     * false -- the caller keeps the ids queued. Without an injected guard
     * the check passes.
     */
    async function onSprintBranch(maintainer, repo, count, what = 'confirmation') {
        if (typeof checkedOutBranch !== 'function') return true;
        let r = null;
        let readError = null;
        try {
            r = await checkedOutBranch(maintainer);
        } catch (err) {
            readError = errText(err);
        }
        const found = r && typeof r.branch === 'string' && r.branch ? r.branch : null;
        const sprintBranch = r && typeof r.sprintBranch === 'string' && r.sprintBranch ? r.sprintBranch : null;
        if (found && sprintBranch && found === sprintBranch) return true;
        const d = describeBranchRead(maintainer, r, readError);
        if (d.unreachable) {
            log(`[kb-work] WARN: maintainer '${maintainer}' (${repo}) ${d.text} -- no pull, bible commit, push or reset is made; ${count} ${what}(s) stay queued for the next round`);
            return false;
        }
        log(`[kb-work] WARN: maintainer '${maintainer}' (${repo}) has ${d.text} checked out, not the sprint branch '${sprintBranch || 'unknown'}' -- no pull, bible commit, push or reset is made there; ${count} ${what}(s) stay queued for the next round`);
        return false;
    }

    /** The changed_files of a basis_mismatch skip as [{path, reason}] (bare path strings accepted). */
    const driftOf = (skip) => (Array.isArray(skip && skip.changed_files) ? skip.changed_files : [])
        .map((f) => (typeof f === 'string' ? { path: f, reason: 'changed' } : f))
        .filter((f) => f && typeof f.path === 'string' && f.path.length > 0)
        .map((f) => ({ path: f.path, reason: typeof f.reason === 'string' && f.reason ? f.reason : 'changed' }));
    /** "a (changed), b (absent)" for a log line, or a placeholder when the tool named none. */
    const describeDrift = (files) => (files.length > 0
        ? files.map((f) => `${f.path} (${f.reason})`).join(', ')
        : 'none named by kb_bible_commit');

    /**
     * A droppedFromBible row as reported: `withdrawn` is true only once the
     * withdrawal reached a pushed bible commit the tool admitted; a withdrawal
     * still queued or not admitted is `withdrawalNotPushed` instead.
     */
    function droppedView(d) {
        const queued = d.withdrawn && (withdrawalsPending.get(d.repo) || new Map()).has(d.id);
        const rec = offeringRecord.get(d.repo);
        const refused = d.withdrawn && !!rec && detailFor(rec).notAdmitted.has(d.id);
        return { ...d, changed_files: d.changed_files.map((f) => ({ ...f })), withdrawn: d.withdrawn && !queued && !refused, withdrawalNotPushed: !!(queued || refused) };
    }

    /**
     * Drop a CONFIRMED id from the bible queue after a reviewer refused its
     * re-verification, or after the bounded retries ran out. Never deletes or
     * demotes the entry: it stays in the maintainer's local KB. When this
     * sprint already merged it into the branch bible (recheckSprintBible),
     * a withdrawal is queued so the branch does not carry it with a drifted
     * basis. Loud: a WARN names the id, the changed cited files and how to
     * retrieve the entry, and the drop is listed by unpublishedBible() for
     * the sprint report.
     */
    function dropFromBible(repo, id, why, changedFiles) {
        const pending = confirmations.get(repo);
        if (pending) { pending.delete(id); if (pending.size === 0) confirmations.delete(repo); }
        const pendingRe = reverifyPending.get(repo);
        if (pendingRe) { pendingRe.delete(id); if (pendingRe.size === 0) reverifyPending.delete(repo); }
        const rounds = skipRounds.get(repo);
        if (rounds) { rounds.delete(id); if (rounds.size === 0) skipRounds.delete(repo); }
        const sel = selector();
        const target = sel && typeof sel.getKbMaintainer === 'function' ? sel.getKbMaintainer(repo) : null;
        const maintainer = (target && target.member) || 'unknown';
        const detail = entryDetails.get(id);
        const merged = sprintMerged.get(repo);
        let withdrawn = false;
        let withdrawNote = '';
        if (merged && merged.has(id)) {
            merged.delete(id);
            const evidence = changedFiles.map((f) => f.path);
            if (evidence.length === 0 && detail && Array.isArray(detail.source_files)) evidence.push(...detail.source_files);
            if (evidence.length > 0) {
                const note = `not re-verified at the sprint head after its cited files changed: ${why}`;
                if (!withdrawalsPending.has(repo)) withdrawalsPending.set(repo, new Map());
                withdrawalsPending.get(repo).set(id, { id, note, evidence_files: evidence });
                const restores = restoresPending.get(repo);
                if (restores) restores.delete(id);
                withdrawnIds.add(id);
                // Recorded like a final-review withdrawal, so the PR body's
                // "KB changes on merge" names it as withdrawn by this run.
                const rec = recordFor(repo);
                const det = detailFor(rec);
                rec.verdicts.set(id, 'demote');
                if (detail && typeof detail.title === 'string') det.titles.set(id, detail.title);
                det.notes.set(id, note);
                withdrawn = true;
                dropWithdrawalRepos.add(repo);
                withdrawNote = '; this sprint had already added it to the branch bible, so a withdrawal is queued for the next bible commit and the branch will not carry it';
            } else {
                withdrawNote = '; WARNING: this sprint already added it to the branch bible and no cited file is known to withdraw it with -- the branch bible still carries it';
            }
        }
        const title = detail && typeof detail.title === 'string' && detail.title ? ` "${detail.title}"` : '';
        const files = changedFiles.map((f) => f.path);
        const hint = files.length > 0
            ? `kb_query {files: ${JSON.stringify(files)}, confidence: ["CONFIRMED"]} on maintainer '${maintainer}'`
            : `kb_query {query: ${JSON.stringify(detail && detail.title ? detail.title : id)}, confidence: ["CONFIRMED"]} on maintainer '${maintainer}'`;
        log(`[kb-work] WARN: dropping ${id}${title} from the bible queue for ${repo}: ${why}; cited files changed since its basis: ${describeDrift(changedFiles)}. The entry is NOT deleted or demoted -- it stays CONFIRMED in maintainer '${maintainer}''s local KB; retrieve it with ${hint}${withdrawNote}`);
        droppedFromBible.push({ repo, id, why, changed_files: changedFiles.map((f) => ({ ...f })), maintainer, withdrawn });
    }

    /**
     * After a post-harvest drop was committed as a withdrawal: an id the
     * BASE bible does not carry was added by this branch alone, so its
     * tombstone would block that id from ever re-merging (withdrawn_tombstone)
     * once the branch lands. Undo the tombstone with a restore (the entry
     * stays out of the bible; the base has none to re-add) so the id can be
     * re-captured later. An id the base bible carries keeps its withdrawal.
     * When the base bible cannot be read, every withdrawal is kept. Never throws.
     */
    async function liftOwnTombstones(repo, ids) {
        if (typeof baseBibleIds !== 'function' || ids.length === 0 || sealedReason) return;
        const pending = withdrawalsPending.get(repo);
        const done = [...new Set(ids)].filter((id) => withdrawnIds.has(id) && !(pending && pending.has(id)));
        if (done.length === 0) return;
        const sel = selector();
        const target = sel && typeof sel.getKbMaintainer === 'function' ? sel.getKbMaintainer(repo) : null;
        if (!target || !target.member) return;
        let baseIds = null;
        let unreadable = '';
        try {
            const base = typeof bibleBase === 'function' ? await bibleBase(target.member) : null;
            if (!base || !base.baseCommit) {
                unreadable = 'no base commit could be determined for the sprint branch';
            } else {
                baseIds = await baseBibleIds(target.member, base.baseCommit);
                if (!(baseIds instanceof Set)) unreadable = `the bible at base commit ${base.baseCommit} could not be read`;
            }
        } catch (err) {
            unreadable = errText(err);
        }
        if (!(baseIds instanceof Set)) {
            log(`[kb-work] could not read the base bible on maintainer '${target.member}' for ${repo} (${unreadable}); the ${done.length} withdrawal(s) are kept, with their tombstones: ${done.join(', ')}`);
            return;
        }
        const own = done.filter((id) => !baseIds.has(id));
        if (own.length === 0) return;
        if (!restoresPending.has(repo)) restoresPending.set(repo, new Set());
        for (const id of own) restoresPending.get(repo).add(id);
        const result = await serialize(repo, () => commitRepo(repo));
        const stillRestoring = restoresPending.get(repo);
        const restoredByTool = new Set(result && Array.isArray(result.restoredIds) ? result.restoredIds : []);
        const rec = recordFor(repo);
        const det = detailFor(rec);
        for (const id of own) {
            if (stillRestoring && stillRestoring.has(id)) continue;
            if (!restoredByTool.has(id)) {
                // The call succeeded but kb_bible_commit did not list the id as
                // restored: its tombstone stays and the withdrawal stays recorded.
                log(`[kb-work] the restore of ${id} for ${repo} was not performed by kb_bible_commit on maintainer '${target.member}': its withdrawal tombstone stays in the branch bible`);
                continue;
            }
            rec.verdicts.delete(id);
            det.notes.delete(id);
            det.admitted.delete(id);
            det.restoredDone.delete(id);
            for (const d of droppedFromBible) if (d.repo === repo && d.id === id) d.withdrawn = false;
            log(`[kb-work] ${id} was added to the branch bible by this sprint alone: it is removed with no tombstone, so a later sprint can capture it again`);
        }
    }

    /**
     * Commit one repository's pending confirmations, withdrawals and
     * restores to the bible on its maintainer, in a single kb_bible_commit
     * call (`ids`, `withdrawals` and `restore_ids` together -- see
     * bibleAttempt). Once confirmations are sealed (a FAIL verdict) `ids` is
     * empty but withdrawals and restores still commit. Never throws; ids that
     * do not reach a pushed commit stay pending for the next round.
     * @returns {Promise<{ committed: number, pending: number, restoredIds?: string[] }>} restoredIds: the ids the tool listed as restored by this call
     */
    async function commitRepo(repo) {
        const pending = confirmations.get(repo);
        const pendingWithdrawals = withdrawalsPending.get(repo);
        const pendingRestores = restoresPending.get(repo);
        const heldConfirmations = (pending && confirmationsSealedReason) ? pending.size : 0;
        const ids = (pending && !confirmationsSealedReason) ? [...pending] : [];
        const withdrawals = pendingWithdrawals ? [...pendingWithdrawals.values()].map((w) => ({ ...w, evidence_files: [...w.evidence_files] })) : [];
        const restoreIds = pendingRestores ? [...pendingRestores] : [];
        const batch = { ids, withdrawals, restoreIds };
        // Nothing to carry and no retirements: no call at all (no member
        // traffic). Retirements alone make a removal-only call with ids [] --
        // but not once confirmations are sealed (a FAIL sprint publishes only
        // its merge-gated withdrawals and restores).
        if (loadSize(batch) === 0 && (confirmationsSealedReason || !retirements.has(repo))) return { committed: 0, pending: heldConfirmations };
        const totalPending = () => loadSize(batch) + heldConfirmations;
        const load = bibleLoad(batch);
        if (sealedReason) return { committed: 0, pending: totalPending() };
        const sel = selector();
        const target = sel && typeof sel.getKbMaintainer === 'function' ? sel.getKbMaintainer(repo) : null;
        if (!target || !target.record) {
            log(`[kb-work] WARN: repository ${repo} has no kb_maintainer -- ${load} stay queued for the bible`);
            return { committed: 0, pending: totalPending() };
        }
        const maintainer = target.member;
        if (typeof gPull !== 'function' || typeof gPush !== 'function' || typeof bibleBase !== 'function') {
            log(`[kb-work] WARN: no git sync wired for the bible commit -- ${load} for ${repo} stay queued`);
            return { committed: 0, pending: totalPending() };
        }
        if (isBusy(maintainer)) {
            log(`[kb-work] WARN: maintainer '${maintainer}' is mid-dispatch -- ${load} for ${repo} stay queued for the next round's bible commit`);
            return { committed: 0, pending: totalPending() };
        }
        // The bible commit runs in the maintainer's INSTALLED fleet server:
        // refuse a build older than this engine requires (fail closed on an
        // unreadable one) before any G-pull or kb_bible_commit.
        const buildGap = await maintainerBuildGap(target.record, repo);
        if (buildGap) {
            const seen = buildGap.build ? describeFleetBuild(buildGap.build) : `unreadable -- the build could not be read (${buildGap.why}), treated as too old`;
            log(`[kb-work] WARNING: bible commit for ${repo} refused on maintainer '${maintainer}': its fleet server build is ${seen}; required build: bible_rules >= ${REQUIRED_MAINTAINER_BIBLE_RULES} -- ${load} stay queued for the next round. Fix: ${memberFleetUpgradeFix(maintainer)}`);
            return { committed: 0, pending: totalPending() };
        }
        let release;
        inFlight.set(maintainer, new Promise((r) => { release = r; }));
        try {
            let outcome = await bibleAttempt(target, repo, batch);
            if (!outcome.ok && outcome.stage === 'G-push') {
                log(`[kb-work] G-push of the bible commit on maintainer '${maintainer}' (${repo}) was rejected (${outcome.error}) -- retrying once: rebase --abort, G-pull, kb_bible_commit, G-push`);
                if (typeof abortRebase === 'function' && (await bibleOnSprintBranch(maintainer, repo, batch))) {
                    try { await abortRebase(maintainer); } catch (err) { log(`[kb-work] rebase --abort on maintainer '${maintainer}' failed (non-fatal): ${errText(err)}`); }
                }
                // The reset throws away the maintainer's local-only commits and
                // uncommitted changes; it is usually also a doer, so only reset
                // when that is the bible commit alone.
                if (!(await bibleOnSprintBranch(maintainer, repo, batch))) return { committed: 0, pending: totalPending() };
                if (!(await resetIsSafe(maintainer, repo))) return { committed: 0, pending: totalPending() };
                outcome = await bibleAttempt(target, repo, batch, { resetToRemoteTip: true });
                if (!outcome.ok && (outcome.stage === 'G-push' || outcome.stage === 'kb_bible_commit')) {
                    // Leave the checkout on the remote tip: an unpushed bible
                    // commit would make the maintainer's next fast-forward
                    // G-pull fail. The ids stay queued and are re-merged by
                    // the next round's kb_bible_commit.
                    if (typeof abortRebase === 'function' && !outcome.branchBlocked && (await bibleOnSprintBranch(maintainer, repo, batch))) {
                        try { await abortRebase(maintainer); } catch { /* best-effort */ }
                    }
                    try { if ((await bibleOnSprintBranch(maintainer, repo, batch)) && (await resetIsSafe(maintainer, repo))) { localRestores.delete(repo); await gPull(maintainer, { resetToRemoteTip: true }); } } catch (err) {
                        log(`[kb-work] WARN: could not reset maintainer '${maintainer}' onto the remote tip after the failed bible commit: ${errText(err)}`);
                    }
                }
            }
            if (!outcome.ok && outcome.branchBlocked) return { committed: 0, pending: totalPending() };
            if (!outcome.ok && outcome.fleetTooOld) {
                log(`[kb-work] WARNING: bible commit for ${repo} cannot run on maintainer '${maintainer}': ${outcome.error} -- ${load} stay queued for the next round`);
                return { committed: 0, pending: totalPending() };
            }
            if (!outcome.ok) {
                log(`[kb-work] WARN: bible commit for ${repo} on maintainer '${maintainer}' failed at ${outcome.stage} (${outcome.error}) -- ${load} stay queued for the next round`);
                return { committed: 0, pending: totalPending() };
            }
            // Withdrawals and restores leave the queue on every successful call,
            // skipped ones included: a skip (not_withdrawable, or a restore with
            // nothing to undo) cannot change by retrying.
            // Only the tool's own answer counts: an answer with no `withdrawn`
            // list (an older apra-fleet whose kb_bible_commit drops the
            // unknown `withdrawals` key) admitted nothing, and an answer with
            // no `restored` list restored nothing.
            const settleTombstoneWork = (result) => {
                const answered = Array.isArray(result.withdrawn);
                const admitted = new Set(answered ? result.withdrawn.filter((id) => typeof id === 'string') : []);
                const restoredNow = Array.isArray(result.restored) ? result.restored.filter((id) => typeof id === 'string') : [];
                const rec = offeringRecord.get(repo);
                const det = rec ? detailFor(rec) : null;
                const notAdmitted = [];
                for (const w of withdrawals) {
                    if (pendingWithdrawals) pendingWithdrawals.delete(w.id);
                    if (admitted.has(w.id)) {
                        if (det) { det.admitted.add(w.id); det.notAdmitted.delete(w.id); }
                    } else {
                        // A withdrawal the tool did not admit withdrew nothing.
                        withdrawnIds.delete(w.id);
                        notAdmitted.push(w.id);
                        if (det) det.notAdmitted.add(w.id);
                    }
                }
                if (!answered && withdrawals.length > 0) {
                    log(`[kb-work] WARN: maintainer '${maintainer}' (${repo}) answered kb_bible_commit with no 'withdrawn' list (an apra-fleet older than the withdrawal route) -- ${notAdmitted.length} demotion(s) were NOT recorded in the bible and stay CONFIRMED: ${notAdmitted.join(', ')}; upgrade apra-fleet on that member`);
                }
                if (pendingWithdrawals && pendingWithdrawals.size === 0) withdrawalsPending.delete(repo);
                for (const id of restoreIds) if (pendingRestores) pendingRestores.delete(id);
                if (pendingRestores && pendingRestores.size === 0) restoresPending.delete(repo);
                if (det) for (const id of restoredNow) det.restoredDone.add(id);
                return { withdrawnCount: withdrawals.length - notAdmitted.length, restoredCount: restoredNow.length, restoredIds: restoredNow };
            };
            if (outcome.bibleSkipped) {
                // The entry merge is provider-wide skipped (the project KB is
                // served over http), so a retry cannot succeed for a
                // confirmation: drop the repo's confirmation state (as for any
                // non-retryable skip) so later rounds do not repeat the call or
                // warn about pending ids. Withdrawals and restores are NOT
                // dropped: the tool wrote their tombstones, and they were
                // published with the bible commit above.
                const reason = typeof outcome.result.reason === 'string' && outcome.result.reason ? outcome.result.reason : 'no reason given';
                confirmations.delete(repo);
                skipRounds.delete(repo);
                reverifyPending.delete(repo);
                retirements.delete(repo);
                const { withdrawnCount, restoredCount, restoredIds } = settleTombstoneWork(outcome.result);
                const tombstoneNote = withdrawals.length + restoreIds.length > 0
                    ? `; ${withdrawnCount} withdrawal(s) and ${restoredCount} restore(s)${restoredIdList(restoredIds)} ${outcome.pushed ? 'committed and pushed' : 'already in the bible -- nothing to push'}`
                    : '';
                log(`[kb-work] kb_bible_commit skipped the entry merge for ${repo} on maintainer '${maintainer}': ${reason} -- ${ids.length} confirmation(s) dropped from the bible queue${tombstoneNote}.`);
                return { committed: outcome.pushed ? withdrawnCount + restoredCount : 0, pending: heldConfirmations, restoredIds };
            }
            // The call succeeded: whatever retirements the maintainer held were
            // removed by it (kb_bible_commit drops them at every call).
            retirements.delete(repo);
            const skipped = Array.isArray(outcome.result.skipped) ? outcome.result.skipped : [];
            // A skip whose cause can clear (basis_mismatch: the cited files at
            // the maintainer's HEAD differ from the recorded basis -- the entry
            // was captured against commits not pulled yet, or a later commit
            // changed a file it cites) stays queued and is offered to the next
            // reviewer for RE-VERIFICATION, with the changed files named: a
            // CONFIRM re-stamps its basis at HEAD (kb_promote) and the next
            // bible commit merges it; a refusal drops it. With no verdict it
            // is retried for a bounded number of rounds, then dropped
            // (dropFromBible: loud, retrievable, never deleted or demoted).
            // Any other skip (not CONFIRMED or unknown, no source files) cannot
            // change by retrying and leaves the queue. Merged ids leave it too.
            // A round can carry withdrawals or restores only, so pending may be absent.
            if (!skipRounds.has(repo)) skipRounds.set(repo, new Map());
            const rounds = skipRounds.get(repo);
            const retained = [];
            const dropped = [];
            const exhausted = [];
            for (const x of skipped) {
                if (!x || typeof x.id !== 'string') continue;
                if (!KB_RETRYABLE_SKIP_REASONS.has(x.reason)) { dropped.push(x); continue; }
                const n = (rounds.get(x.id) || 0) + 1;
                if (n >= skipRetryRounds) { exhausted.push({ ...x, rounds: n }); continue; }
                rounds.set(x.id, n);
                retained.push(x);
                if (!reverifyPending.has(repo)) reverifyPending.set(repo, new Map());
                reverifyPending.get(repo).set(x.id, { id: x.id, changed_files: driftOf(x) });
            }
            const keep = new Set(retained.map((x) => x.id));
            for (const id of ids) {
                if (keep.has(id)) continue;
                if (pending) pending.delete(id);
                rounds.delete(id);
            }
            if (pending && pending.size === 0) confirmations.delete(repo);
            if (rounds.size === 0) skipRounds.delete(repo);
            const skippedIds = new Set(skipped.map((x) => x && x.id));
            const { withdrawnCount, restoredCount, restoredIds } = settleTombstoneWork(outcome.result);
            const mergedIds = Array.isArray(outcome.result.merged)
                ? outcome.result.merged.filter((id) => typeof id === 'string')
                : ids.filter((id) => !skippedIds.has(id));
            const merged = mergedIds.length;
            // Remember what this sprint put on the branch bible (re-checked at
            // the final head by recheckSprintBible); a merged id needs no
            // re-verification any more.
            if (mergedIds.length > 0) {
                if (!sprintMerged.has(repo)) sprintMerged.set(repo, new Set());
                const pendingRe = reverifyPending.get(repo);
                for (const id of mergedIds) {
                    sprintMerged.get(repo).add(id);
                    if (pendingRe) pendingRe.delete(id);
                }
                if (pendingRe && pendingRe.size === 0) reverifyPending.delete(repo);
            }
            const describe = (list) => list.map((x) => (x.reason ? `${x.id} (${x.reason})` : x.id)).join(', ');
            if (dropped.length > 0) {
                log(`[kb-work] kb_bible_commit skipped ${dropped.length} id(s) for ${repo} that cannot succeed on a retry (dropped from the queue, with the reason the tool returned): ${describe(dropped)}`);
            }
            if (retained.length > 0) {
                log(`[kb-work] kb_bible_commit skipped ${retained.length} id(s) for ${repo} for a reason that can clear (kept queued for the next round and offered to the next reviewer for re-verification, at most ${skipRetryRounds} skipped rounds in a row): ${retained.map((x) => `${x.id} (${x.reason}) [changed: ${describeDrift(driftOf(x))}]`).join(', ')}`);
            }
            for (const x of exhausted) {
                dropFromBible(repo, x.id, `kb_bible_commit skipped it with reason ${x.reason || 'unknown'} for ${x.rounds} round(s) in a row and no reviewer re-verified it`, driftOf(x));
            }
            // Bible entries the maintainer KB holds as superseded or invalidated
            // are removed by the tool at every call; name each one here so the
            // removal is visible in the run log, not only in the commit message.
            const removed = Array.isArray(outcome.result.removed) ? outcome.result.removed.filter((x) => x && typeof x.id === 'string') : [];
            if (removed.length > 0) {
                log(`[kb-work] kb_bible_commit removed ${removed.length} superseded/invalidated entry(ies) from the bible for ${repo}: ${describe(removed)}`);
            }
            if (loadSize(batch) === 0) {
                log(`[kb-work] removal-only bible commit for ${repo} on maintainer '${maintainer}': ${outcome.pushed ? `${removed.length} removal(s) committed and pushed` : 'nothing to remove -- nothing to push'}`);
            } else {
                log(`[kb-work] bible commit for ${repo} on maintainer '${maintainer}': ${describeCounts(merged, withdrawnCount, restoredCount)}${restoredIdList(restoredIds)} ${outcome.pushed ? 'committed and pushed' : 'already in the bible -- nothing to push'}`);
            }
            const confirmationsLeft = (confirmations.get(repo) || new Set()).size;
            return {
                committed: outcome.pushed ? merged + withdrawnCount + restoredCount : 0,
                pending: confirmationsLeft + (withdrawalsPending.get(repo) || new Map()).size + (restoresPending.get(repo) || new Set()).size,
                restoredIds,
            };
        } finally {
            inFlight.delete(maintainer);
            release();
        }
    }

    /**
     * The body of demotionCandidates(), run inside its isBusy/inFlight
     * bracket. Never throws.
     * @returns {Promise<object[]>}
     */
    async function readDemotionCandidates(target, changedFilesFor, scopeLabel) {
        const reported = reportedWrongEntries();
        const whyNot = new Map();
        const offered = await readDemotionCandidatesFor(target, changedFilesFor, scopeLabel, reported, whyNot);
        // Every reported id this repository's read did not offer is logged
        // with the reason (a specific one when the read recorded it).
        const offeredIds = new Set(offered.map((e) => e.id));
        for (const r of reported) {
            if (offeredIds.has(r.id)) continue;
            log(`[kb-work] reported-wrong entry ${r.id} not offered to the final review for ${target.repo}: ${whyNot.get(r.id) || 'no demotion candidates could be read for this repository (see the log lines above)'}`);
        }
        return offered;
    }

    /**
     * The CONFIRMED half of the harvest review: every CONFIRMED entry of the
     * repository's bible (kb_list, a listing that needs no search term and
     * does not count as a use), minus what this sprint already judged, in
     * rotation order. Same support gate as the final review's demotions.
     * Never throws.
     * @returns {Promise<object[]>}
     */
    async function readHarvestDemotionCandidates(target) {
        const gap = await withdrawalSupportGap(target.record, target.repo, target.member);
        if (gap) {
            log(`[kb-work] WARN: maintainer '${target.member}' (${target.repo}): ${gap} -- the harvest review offers no demotion candidates`);
            return [];
        }
        let rows;
        try {
            const res = await memberCall(target.record, 'kb_list', { confidence: ['CONFIRMED'] });
            if (isToolError(res)) throw new Error(toolErrorText(res));
            const parsed = parseResult(res);
            rows = parsed && Array.isArray(parsed.results) ? parsed.results : [];
        } catch (err) {
            log(`[kb-work] could not list CONFIRMED entries for the harvest review on maintainer '${target.member}' (non-fatal): ${errText(err)}`);
            return [];
        }
        const judged = new Set([
            ...((offeringRecord.get(target.repo) || {}).offered || []),
            ...withdrawnIds,
            ...(confirmations.get(target.repo) || []),
            ...(sprintMerged.get(target.repo) || []),
            ...(offeredReverify.get(target.repo) || []),
        ]);
        const offerable = rotateForHarvest(rows.filter((e) => isDemotableCandidate(e) && !judged.has(e.id)), sprintStartMs());
        // An entry a role reported wrong this sprint (the final reviewer
        // included) goes first, so the budget can never leave it out.
        const reported = new Map(reportedWrongEntries().map((r) => [r.id, r.reasons]));
        return [
            ...offerable.filter((e) => reported.has(e.id)).map((e) => ({ ...e, reported_wrong: reported.get(e.id) })),
            ...offerable.filter((e) => !reported.has(e.id)),
        ];
    }

    /** The kb_wrong reports so far, [{ id, count, reasons }] (never throws). */
    function reportedWrongEntries() {
        if (typeof reportedWrong !== 'function') return [];
        try {
            const rows = reportedWrong();
            return (Array.isArray(rows) ? rows : []).filter((r) => r && typeof r.id === 'string' && r.id);
        } catch (err) {
            log(`[kb-work] could not read the kb_wrong reports (non-fatal): ${errText(err)}`);
            return [];
        }
    }

    async function readDemotionCandidatesFor(target, changedFilesFor, scopeLabel, reported, whyNot) {
        // Feature detection FIRST, before any git or KB traffic: a maintainer
        // that cannot record a withdrawal, or whose KB could not apply one
        // after the merge, is offered nothing to judge. Never a fallback to
        // an immediate demotion.
        const gap = await withdrawalSupportGap(target.record, target.repo, target.member);
        if (gap) {
            log(`[kb-work] WARN: maintainer '${target.member}' (${target.repo}): ${gap} -- offering no demotion candidates`);
            return [];
        }
        // Same branch guard flushRepo/commitRepo apply before every G-pull
        // on the maintainer: a fast-forward merge does not care what
        // branch HEAD is currently on, only that HEAD is an ancestor of
        // the fetched tip, so pulling on a maintainer not actually on the
        // sprint branch could silently advance the wrong branch.
        if (!(await onSprintBranch(target.member, target.repo, 0, 'demotion candidate read'))) return [];
        let changed;
        try {
            changed = await changedFilesFor(target.member);
        } catch (err) {
            log(`[kb-work] could not compute ${scopeLabel} changed files on maintainer '${target.member}' (non-fatal): ${err.message}`);
            return [];
        }
        const files = Array.isArray(changed) ? changed.filter((f) => typeof f === 'string' && f.trim()) : [];
        // Entries an earlier final review on this branch withdrew: offered
        // FIRST and regardless of the changed files (they are this branch's
        // own pending KB change), so a hold can restore one.
        let earlier = [];
        if (typeof branchWithdrawals === 'function') {
            // A failed read -- thrown, or `.read` answering ok:false (the plain
            // read is failSoft and answers [] instead) -- means an earlier
            // withdrawal can be offered unmarked; the PR body then treats every
            // held id as restorable (over-lists, never hides).
            const readFailed = (why) => {
                detailFor(recordFor(target.repo)).branchReadFailed = true;
                log(`[kb-work] could not read this branch's earlier withdrawals on maintainer '${target.member}' (non-fatal): ${why}`);
            };
            try {
                const res = typeof branchWithdrawals.read === 'function'
                    ? await branchWithdrawals.read(target.member)
                    : { ok: true, rows: await branchWithdrawals(target.member) };
                if (!res || res.ok !== true) {
                    readFailed((res && res.error) || 'the read failed');
                } else {
                    // A later successful read settles what an earlier failed
                    // one left unknown: the flag describes the latest read.
                    detailFor(recordFor(target.repo)).branchReadFailed = false;
                    earlier = (Array.isArray(res.rows) ? res.rows : [])
                        .filter((e) => isDemotableCandidate(e))
                        .map((e) => ({ ...e, withdrawn_on_branch: true }));
                }
            } catch (err) {
                readFailed(errText(err));
            }
        }
        if (files.length === 0 && earlier.length === 0 && reported.length === 0) return [];
        // Two reads, merged by id (the bible view wins on a shared id): every
        // CONFIRMED entry the branch's bible holds that cites a changed file,
        // and the maintainer's own CONFIRMED rows (promoted this sprint, not
        // in the bible yet). Each read degrades on its own.
        const readOne = async (label, args) => {
            try {
                const res = await memberCall(target.record, 'kb_query', args);
                if (isToolError(res)) {
                    log(`[kb-work] kb_query for ${label} demotion candidates rejected on maintainer '${target.member}' (non-fatal): ${toolErrorText(res)}`);
                    return [];
                }
                const parsed = parseResult(res);
                return parsed && Array.isArray(parsed.l1_results) ? parsed.l1_results
                    : (parsed && Array.isArray(parsed.results) ? parsed.results : []);
            } catch (err) {
                log(`[kb-work] could not read ${label} demotion candidates from maintainer '${target.member}' (non-fatal): ${err.message}`);
                return [];
            }
        };
        const results = [];
        const seen = new Set(earlier.map((e) => e.id));
        const reads = [];
        if (files.length > 0) reads.push(await readOne('bible', buildBibleDemotionCandidateQuery(files)));
        if (files.length > 0 || reported.length > 0) reads.push(await readOne('own', buildDemotionCandidateQuery(target.record.id)));
        // Reported ids neither read returned: the branch bible, by id.
        const unresolved = reported.map((r) => r.id).filter((id) => !seen.has(id) && !reads.some((rows) => rows.some((e) => e && e.id === id)));
        if (unresolved.length > 0 && typeof bibleEntriesById === 'function') {
            try {
                const res = await bibleEntriesById(target.member, unresolved);
                if (res && res.ok === true) reads.push(Array.isArray(res.rows) ? res.rows : []);
                else log(`[kb-work] could not read the branch bible for reported-wrong entries on maintainer '${target.member}' (non-fatal): ${(res && res.error) || 'the read failed'}`);
            } catch (err) {
                log(`[kb-work] could not read the branch bible for reported-wrong entries on maintainer '${target.member}' (non-fatal): ${errText(err)}`);
            }
        }
        for (const rows of reads) {
            for (const e of rows) {
                if (!e || typeof e.id !== 'string' || seen.has(e.id)) continue;
                seen.add(e.id);
                results.push(e);
            }
        }
        const fileSet = new Set(files);
        const touchesChangedFiles = (e) => Array.isArray(e.source_files) && e.source_files.some((f) => fileSet.has(f));
        const reverifyIds = offeredReverify.get(target.repo) || new Set();
        // Entries a doer or reviewer reported wrong: offered even when they
        // cite no changed file (the report is the relevance), under the same
        // eligibility rules and re-verification exclusion as every other
        // candidate. Marked with the clipped reasons so the final reviewer
        // sees why.
        const reportedBy = new Map(reported.map((r) => [r.id, r]));
        const markReported = (e) => {
            const r = reportedBy.get(e.id);
            return r ? { ...e, reported_wrong: r.reasons.slice(), reported_wrong_count: r.count } : e;
        };
        const reportedRows = [];
        for (const r of reported) {
            if (earlier.some((e) => e.id === r.id)) continue;
            const row = results.find((e) => e && e.id === r.id);
            if (!row) { whyNot.set(r.id, "not among this repository's CONFIRMED entries the maintainer could read, nor in its branch bible (it may belong to another repository, or is not CONFIRMED)"); continue; }
            if (!isDemotableCandidate(row)) { whyNot.set(r.id, 'not a demotable entry (it is not CONFIRMED, is superseded, or is a user directive)'); continue; }
            if (reverifyIds.has(r.id)) { whyNot.set(r.id, 'it is already offered for re-verification in this review'); continue; }
            reportedRows.push(markReported(row));
        }
        const reportedIdSet = new Set(reportedRows.map((e) => e.id));
        // Filter the WHOLE read first (eligibility, then relevance), and only
        // cap the survivors -- see the method comment.
        const allOffered = [
            ...earlier.map(markReported),
            ...reportedRows,
            // An id offered for RE-VERIFICATION in this review (its bible
            // commit was refused for a drifted basis) is judged there, never
            // in both blocks at once.
            ...results.filter((e) => isDemotableCandidate(e) && touchesChangedFiles(e)
                && !reportedIdSet.has(e.id) && !reverifyIds.has(e.id)),
        ];
        const offered = allOffered.slice(0, KB_MAX_DEMOTION_CANDIDATES);
        for (const e of allOffered.slice(KB_MAX_DEMOTION_CANDIDATES)) {
            if (reportedBy.has(e.id)) whyNot.set(e.id, `over the offer cap of ${KB_MAX_DEMOTION_CANDIDATES} candidates`);
        }
        offeredDemotions.set(target.repo, new Set(offered.map((e) => e.id)));
        if (offered.length > 0) {
            const rec = recordFor(target.repo);
            const det = detailFor(rec);
            for (const e of offered) {
                rec.offered.add(e.id);
                if (typeof e.title === 'string') det.titles.set(e.id, e.title);
                if (e.withdrawn_on_branch) {
                    det.restorable.add(e.id);
                    det.branchRows.set(e.id, {
                        title: typeof e.base_title === 'string' ? e.base_title : (typeof e.title === 'string' ? e.title : ''),
                        note: typeof e.tombstone_note === 'string' ? e.tombstone_note : '',
                    });
                }
            }
            log(`[kb-work] demotion candidates offered to the final review for ${target.repo}: ${offered.length} id(s): ${offered.map((e) => e.id).join(', ')}`);
        }
        return offered;
    }

    /**
     * After the sprint branch was pushed from a maintainer checkout (the
     * publish push), settle the restores that sat in a local bible commit
     * whose own push had failed: when origin now holds the checkout's bible
     * and the branch bible no longer carries the id's tombstone, the restore
     * landed, so the PR body must not list the id as withdrawn. A probe or
     * branch read that cannot answer, an unpushed commit, or a tombstone
     * still on the branch leaves the id queued and listed (the safe
     * direction). A reset onto the remote tip drops the local commit, so it
     * clears the repo's local restores. Never throws.
     * @returns {Promise<string[]>} the ids settled
     */
    async function settlePublishedRestores() {
        const settled = [];
        for (const [repo, ids] of [...localRestores]) {
            const sel = selector();
            const target = sel && typeof sel.getKbMaintainer === 'function' ? sel.getKbMaintainer(repo) : null;
            if (!target || !target.member) continue;
            const where = await bibleOnOrigin(target.member);
            if (where.unpushed !== false) continue;
            // And the branch bible must no longer carry the tombstone: a read
            // that fails or still lists the id leaves it listed.
            if (!branchWithdrawals || typeof branchWithdrawals.read !== 'function') continue;
            let still;
            try {
                const res = await branchWithdrawals.read(target.member);
                if (!res || res.ok !== true) continue;
                still = new Set((Array.isArray(res.rows) ? res.rows : []).map((r) => r && r.id));
            } catch { continue; }
            const rec = offeringRecord.get(repo);
            const det = rec ? detailFor(rec) : null;
            const pendingRestores = restoresPending.get(repo);
            const here = [...ids].filter((id) => !still.has(id));
            for (const id of here) {
                if (det) det.restoredDone.add(id);
                if (pendingRestores) pendingRestores.delete(id);
                ids.delete(id);
                settled.push(id);
            }
            if (pendingRestores && pendingRestores.size === 0) restoresPending.delete(repo);
            if (ids.size === 0) localRestores.delete(repo);
            if (here.length > 0) log(`[kb-work] the branch push landed the bible commit holding the restore(s) for ${repo} on maintainer '${target.member}': ${here.join(', ')}`);
        }
        return settled;
    }

    /** This run's offering record as the PR body report (see kbChangesReport), or null. */
    function buildKbChangesReport() {
        const out = { withdrawn: [], notRecorded: [], noVerdict: [], kept: 0, restored: 0, refused: [], notPushed: [] };
        let any = false;
        for (const [repo, rec] of offeringRecord) {
            if (rec.offered.size === 0 && rec.verdicts.size === 0) continue;
            any = true;
            const det = detailFor(rec);
            const pending = withdrawalsPending.get(repo);
            out.restored += det.restoredDone.size;
            for (const [id, v] of rec.verdicts) {
                if (v === 'demote') {
                    const row = { id, title: det.titles.get(id) || '', note: det.notes.get(id) || '' };
                    if (det.notAdmitted.has(id)) { out.notRecorded.push(row); continue; }
                    out.withdrawn.push(row);
                    if (pending && pending.has(id)) out.notPushed.push(id);
                } else if (v === 'holds') {
                    out.kept += 1;
                } else if (v === 'none') out.noVerdict.push(id);
                else if (v.startsWith('refused:')) out.refused.push({ id, reason: v.slice('refused:'.length) });
            }
            for (const id of rec.offered) if (!rec.verdicts.has(id)) out.noVerdict.push(id);
        }
        if (captureLintRefusals.size > 0) {
            any = true;
            out.captureRefusals = Object.fromEntries(captureLintRefusals);
        }
        return any ? out : null;
    }

    /**
     * The withdrawn tombstones each repository's sprint branch adds over its
     * base, read on that repository's maintainer with the same read the
     * relaunch offer uses (branchWithdrawals, its `.read` variant when it has
     * one, which tells a failed read from "none"): [{ repo, member, ok, rows,
     * error }]. A maintainer not on the sprint branch, or a read that throws,
     * is ok:false -- never "nothing carried". Never throws.
     */
    async function readCarriedWithdrawals() {
        const out = [];
        if (!active || typeof branchWithdrawals !== 'function') return out;
        const sel = selector();
        if (!sel || typeof sel.maintainers !== 'function' || typeof sel.getKbMaintainer !== 'function') return out;
        let repos;
        try {
            repos = [...sel.maintainers()].filter(([, m]) => m && m.member).map(([repo]) => repo);
        } catch (err) {
            log(`[kb-work] WARN: could not list the kb_maintainers for the PR body's KB section: ${errText(err)}`);
            return out;
        }
        for (const repo of repos) {
            const m = sel.getKbMaintainer(repo);
            if (!m || !m.member) continue;
            const fail = (error) => {
                log(`[kb-work] WARN: this branch's withdrawn tombstones could not be read for ${repo} on maintainer '${m.member}' (${error}) -- the PR body says so`);
                out.push({ repo, member: m.member, ok: false, rows: [], error });
            };
            try {
                if (typeof checkedOutBranch === 'function') {
                    let r = null;
                    let readError = null;
                    try {
                        r = await checkedOutBranch(m.member);
                    } catch (err) {
                        readError = errText(err);
                    }
                    const found = r && typeof r.branch === 'string' && r.branch ? r.branch : null;
                    const sprintBranch = r && typeof r.sprintBranch === 'string' && r.sprintBranch ? r.sprintBranch : null;
                    if (!(found && sprintBranch && found === sprintBranch)) {
                        const d = describeBranchRead(m.member, r, readError);
                        fail(d.unreachable
                            ? `maintainer '${m.member}' ${d.text}`
                            : `${d.text} is checked out, not the sprint branch '${sprintBranch || 'unknown'}'`);
                        continue;
                    }
                }
                const res = typeof branchWithdrawals.read === 'function'
                    ? await branchWithdrawals.read(m.member)
                    : { ok: true, rows: await branchWithdrawals(m.member) };
                if (!res || res.ok !== true) { fail((res && res.error) || 'the read failed'); continue; }
                out.push({ repo, member: m.member, ok: true, rows: Array.isArray(res.rows) ? res.rows : [] });
            } catch (err) {
                fail(errText(err));
            }
        }
        return out;
    }

    /**
     * Merge the branch reads into the report (see kbChangesOnMerge). An id
     * this run withdrew is already listed; one it restored is gone; every
     * other branch tombstone is carried. The read is the maintainer's HEAD,
     * so a restore committed there but never pushed (push rejected, reset
     * unsafe) hides a tombstone the remote branch still has: every id still
     * queued as a restore that was offered as an earlier branch withdrawal
     * (any held id when the offer's branch read failed), and that the read
     * does not show, is carried too (`restoreNotPushed`).
     */
    function mergeCarriedWithdrawals(base, reads) {
        const out = base || { withdrawn: [], notRecorded: [], noVerdict: [], kept: 0, restored: 0, refused: [], notPushed: [] };
        out.carried = [];
        out.unreadable = [];
        const listed = new Set(out.withdrawn.map((w) => w.id));
        for (const r of reads) {
            if (!r.ok) { out.unreadable.push({ repo: r.repo, member: r.member, error: r.error }); continue; }
            const rec = offeringRecord.get(r.repo);
            const det = rec ? detailFor(rec) : null;
            const carriedHere = [];
            for (const row of r.rows) {
                if (!row || typeof row.id !== 'string' || !row.id || listed.has(row.id)) continue;
                if (det && det.restoredDone.has(row.id)) continue;
                listed.add(row.id);
                const verdict = rec ? rec.verdicts.get(row.id) : undefined;
                out.carried.push({
                    id: row.id,
                    title: typeof row.base_title === 'string' ? row.base_title : (typeof row.title === 'string' ? row.title : ''),
                    note: typeof row.tombstone_note === 'string' ? row.tombstone_note : '',
                    kept: verdict === 'holds',
                });
                carriedHere.push(row.id);
            }
            const unpushedRestores = restoresPending.get(r.repo);
            if (det && unpushedRestores) {
                for (const id of unpushedRestores) {
                    if (listed.has(id) || det.restoredDone.has(id) || !(det.restorable.has(id) || det.branchReadFailed)) continue;
                    listed.add(id);
                    const known = det.branchRows.get(id) || {};
                    out.carried.push({
                        id,
                        title: known.title || det.titles.get(id) || '',
                        note: known.note || '',
                        kept: true,
                        restoreNotPushed: true,
                    });
                    carriedHere.push(id);
                }
            }
            if (carriedHere.length > 0) {
                const ids = new Set(carriedHere);
                out.noVerdict = out.noVerdict.filter((id) => !ids.has(id));
                out.notRecorded = out.notRecorded.filter((w) => !ids.has(w.id));
                log(`[kb-work] withdrawals this branch carries from an earlier run for ${r.repo} (merging applies them): ${carriedHere.join(', ')}`);
            }
        }
        return (base || out.carried.length > 0 || out.unreadable.length > 0) ? out : null;
    }

    /** JSON [member id, repo] -> the maintainer build once it passed the bible-commit gate (cached for the sprint). */
    const maintainerBuildOk = new Map();

    /**
     * The bible-commit build gate: null when `record`'s fleet server reports a
     * bible_rules revision at or above REQUIRED_MAINTAINER_BIBLE_RULES,
     * otherwise { build, why } for the WARN (build null when it could not be
     * read). Read through kb_capabilities on the maintainer's own session.
     * Only a pass is cached: a too-old or unreadable build is re-read at the
     * next round, so an upgrade mid-sprint lets the queue drain.
     */
    async function maintainerBuildGap(record, repo) {
        const key = record && record.id ? JSON.stringify([record.id, repo || '']) : null;
        if (key && maintainerBuildOk.has(key)) return null;
        let caps;
        try {
            const res = await memberCall(record, KB_CAPABILITIES_TOOL, {}, KB_MAINTAINER_CALL);
            if (isToolError(res)) return { build: null, why: `${KB_CAPABILITIES_TOOL} failed: ${toolErrorText(res)}` };
            caps = parseResult(res);
        } catch (err) {
            return { build: null, why: `${KB_CAPABILITIES_TOOL} failed: ${errText(err)}` };
        }
        const build = fleetBuildOf(caps);
        if (!build) return { build: null, why: `${KB_CAPABILITIES_TOOL} reported no fleet_build (a server older than the build gate)` };
        if (build.bibleRules < REQUIRED_MAINTAINER_BIBLE_RULES) return { build, why: 'its bible rules are older than required' };
        if (key) maintainerBuildOk.set(key, build);
        return null;
    }

    /** JSON [member id, repo] -> definite withdrawal-support answer: null (supported) or the gap (cached for the sprint). */
    const withdrawalSupport = new Map();

    /**
     * Whether `record` can carry a merge-carried withdrawal: null when it
     * can, otherwise what is missing (for the WARN). Two checks, on the
     * maintainer's own session, a local member included (it is served by
     * the separately running local apra-fleet server, which can be an older
     * build than this engine):
     *  1. its tools/list names KB_CAPABILITIES_TOOL -- the version gate, as
     *     that tool ships with kb_bible_commit's withdrawals/restore_ids;
     *  2. that tool's `routes` include KB_WITHDRAW_ROUTE -- a local SQLite
     *     KB always lists it, an http KB server only when it serves it.
     * Any doubt (no listTools wired, an unreadable answer, a failed or
     * rejected call) is a gap -- fail closed, never offer a demotion that
     * cannot land. Only the two definite answers are cached, per member AND
     * repository (kb_capabilities describes the session's project KB, and a
     * member can maintain more than one repository); a failure is retried at
     * the next offering.
     */
    async function withdrawalSupportGap(record, repo, member) {
        const key = record && record.id ? JSON.stringify([record.id, repo || '']) : null;
        if (key && withdrawalSupport.has(key)) return withdrawalSupport.get(key);
        const settle = (gap) => { if (key) withdrawalSupport.set(key, gap); return gap; };
        if (typeof listTools !== 'function') return 'its tools cannot be listed (no member session channel)';
        const read = await readToolsList(listTools, record, { log, prefix: '[kb-work]', memberName: member || (record && record.name) });
        if (read.error) return `its tools could not be listed (${errText(read.error)})`;
        if (!read.tools) return 'its tools/list answer was unreadable';
        const tools = read.tools;
        if (!tools.some((t) => t && t.name === KB_CAPABILITIES_TOOL)) {
            return settle(`its apra-fleet server does not offer ${KB_CAPABILITIES_TOOL} (older version; upgrade apra-fleet on that member)`);
        }
        let caps;
        try {
            const res = await memberCall(record, KB_CAPABILITIES_TOOL, {}, KB_MAINTAINER_CALL);
            if (isToolError(res)) return `${KB_CAPABILITIES_TOOL} failed: ${toolErrorText(res)}`;
            caps = parseResult(res);
        } catch (err) {
            return `${KB_CAPABILITIES_TOOL} failed: ${errText(err)}`;
        }
        if (!caps || !Array.isArray(caps.routes)) return `${KB_CAPABILITIES_TOOL} answered no routes list`;
        // One line per member and repository: a definite answer is cached
        // below, so a later offering never reaches this point again.
        const contract = typeof caps.contract === 'string' && caps.contract ? `, contract=${caps.contract}` : '';
        log(`[kb-work] ${KB_CAPABILITIES_TOOL} on '${member || (record && record.name) || (record && record.id) || 'unknown'}' (${repo || 'unknown repository'}): routes=[${caps.routes.join(', ')}]${contract}`);
        if (!caps.routes.includes(KB_WITHDRAW_ROUTE)) {
            return settle(`its KB server does not serve the '${KB_WITHDRAW_ROUTE}' route (${KB_CAPABILITIES_TOOL} routes: ${caps.routes.join(', ') || 'none'}), so a merged withdrawal could never apply`);
        }
        return settle(null);
    }

    /**
     * The kb_holds ids of a role's output: reviewer-only (a hold is the other
     * half of a demotion verdict), non-empty strings (an {id} object is
     * accepted too), de-duplicated in order. Anything else is logged.
     */
    function holdIdsOf(role, result) {
        const raw = (result && Array.isArray(result.kb_holds)) ? result.kb_holds : [];
        if (raw.length === 0) return [];
        if (!KB_PROMOTER_ROLES.has(role)) {
            log(`[kb-work] refused -- ${role}: kb_holds refused -- a hold is reviewer-only`);
            return [];
        }
        const out = [];
        for (const h of raw) {
            const id = typeof h === 'string' ? h : (h && typeof h.id === 'string' ? h.id : '');
            if (!id) { log(`[kb-work] refused -- ${role}: hold missing id`); continue; }
            if (!out.includes(id)) out.push(id);
        }
        return out;
    }

    /**
     * Resolve the FINAL review's demotion verdicts against its open offer for
     * `repo`, record them (demotionVerdicts), close the offer, and return the
     * demotions to execute. Every offered id should be in exactly one of
     * kb_demotions and kb_holds: an id in both is refused on both sides, an
     * id not offered is refused, and an offered id with no verdict is
     * recorded as no-verdict -- logged, never a stall or a re-dispatch.
     * @returns {{ accepted: object[], held: string[], refused: number }}
     */
    function resolveDemotionVerdicts(role, repo, demotions, holds) {
        const offered = offeredDemotions.get(repo) || new Set();
        const holdSet = new Set(holds);
        const both = new Set(demotions.filter((d) => holdSet.has(d.id)).map((d) => d.id));
        let refused = 0;
        for (const id of both) { log(`[kb-work] refused -- ${role}: ${id} is in both kb_demotions and kb_holds -- no verdict`); refused += 2; }
        const accepted = [];
        for (const d of demotions) {
            if (both.has(d.id)) continue;
            if (!offered.has(d.id)) { log(`[kb-work] refused -- ${role}: demotion ${d.id} not in this dispatch's candidate block`); refused += 1; continue; }
            accepted.push(d);
        }
        const held = [];
        for (const id of holds) {
            if (both.has(id)) continue;
            if (!offered.has(id)) { log(`[kb-work] refused -- ${role}: hold ${id} not in this dispatch's candidate block`); refused += 1; continue; }
            held.push(id);
        }
        const judged = new Set([...accepted.map((d) => d.id), ...held]);
        const noVerdict = [...offered].filter((id) => !judged.has(id));
        // One verdict line per offered id (a refused id may not be offered at
        // all; it still gets its line), and the same verdict in the record.
        const rec = recordFor(repo);
        const verdictOf = (id, v) => { rec.verdicts.set(id, v); log(`[kb-work] demotion verdict for ${id}: ${v}`); };
        for (const d of accepted) { verdictOf(d.id, 'demote'); detailFor(rec).notes.set(d.id, d.reason); }
        for (const id of held) verdictOf(id, 'holds');
        for (const id of noVerdict) {
            verdictOf(id, both.has(id) ? 'refused:in both kb_demotions and kb_holds' : 'none');
        }
        for (const d of demotions) if (!offered.has(d.id) && !both.has(d.id)) verdictOf(d.id, 'refused:not in the candidate block');
        for (const id of holds) if (!offered.has(id) && !both.has(id)) verdictOf(id, 'refused:not in the candidate block');
        demotionVerdicts.set(repo, {
            offered: [...offered],
            demoted: accepted.map((d) => d.id),
            held,
            noVerdict,
        });
        demotionOfferOpen.delete(repo);
        log(`[kb-work] final review demotion verdicts for ${repo}: ${offered.size} offered [${[...offered].join(', ')}], ${accepted.length} demoted [${accepted.map((d) => d.id).join(', ')}], ${held.length} held [${held.join(', ')}], ${noVerdict.length} with no verdict [${noVerdict.join(', ')}]`);
        for (const d of accepted) log(`[kb-work] demote ${d.id} (${role}): ${d.reason}`);
        for (const id of held) log(`[kb-work] hold ${id} (${role})`);
        return { accepted, held, refused };
    }

    /**
     * Queue the final review's verdicts for `repo`'s next bible commit: each
     * accepted demotion as a withdrawal {id, note, evidence_files} (note = the
     * reviewer's reason) and each hold as a restore id. A hold cancels a
     * pending withdrawal of the same id and vice versa. Withdrawn ids join
     * withdrawnIds so no later knowledge block injects them. Returns the
     * number of withdrawals queued.
     */
    function queueWithdrawals(repo, accepted, held, label = 'final review') {
        if (!withdrawalsPending.has(repo)) withdrawalsPending.set(repo, new Map());
        if (!restoresPending.has(repo)) restoresPending.set(repo, new Set());
        const w = withdrawalsPending.get(repo);
        const r = restoresPending.get(repo);
        for (const d of accepted) {
            w.set(d.id, { id: d.id, note: d.reason, evidence_files: [...d.evidence_files] });
            r.delete(d.id);
            withdrawnIds.add(d.id);
        }
        for (const id of held) {
            r.add(id);
            w.delete(id);
            withdrawnIds.delete(id);
        }
        if (w.size === 0) withdrawalsPending.delete(repo);
        if (r.size === 0) restoresPending.delete(repo);
        if (accepted.length > 0 || held.length > 0) {
            log(`[kb-work] ${label} for ${repo}: ${accepted.length} withdrawal(s) and ${held.length} restore(s) queued for the bible commit on the sprint branch (they take effect only if the branch merges)`);
        }
        return accepted.length;
    }

    /** Every confirmation, withdrawal and restore not yet in a pushed bible commit. */
    function pendingBibleCount() {
        let n = 0;
        for (const ids of confirmations.values()) n += ids.size;
        for (const byId of withdrawalsPending.values()) n += byId.size;
        for (const ids of restoresPending.values()) n += ids.size;
        return n;
    }

    function enqueue(repo, kind, role, payload) {
        if (!queues.has(repo)) queues.set(repo, []);
        queues.get(repo).push({ kind, role, payload });
    }

    /** Repositories whose maintainer is `memberName`. */
    function reposMaintainedBy(memberName) {
        const sel = selector();
        if (!sel || typeof sel.maintainers !== 'function') return [];
        const out = [];
        for (const [repo, m] of sel.maintainers()) if (m && m.member === memberName) out.push(repo);
        return out;
    }

    return {
        /**
         * Dispatch lifecycle: a dispatch is starting on `memberName`. Marks it
         * busy (no queued KB write starts on it from here on) and waits out a
         * write already in flight to it. Never throws.
         */
        async dispatchStarted(memberName) {
            if (!memberName) return;
            busy.set(memberName, (busy.get(memberName) || 0) + 1);
            const pending = inFlight.get(memberName);
            if (pending) await pending;
        },
        /**
         * Dispatch lifecycle: a dispatch on `memberName` ended. When it was the
         * last open one, apply the writes that queued up behind it for every
         * repository it maintains. Never throws.
         */
        async dispatchEnded(memberName) {
            if (!memberName) return;
            const n = (busy.get(memberName) || 0) - 1;
            if (n > 0) { busy.set(memberName, n); return; }
            busy.delete(memberName);
            for (const repo of reposMaintainedBy(memberName)) {
                try { await flush(repo); } catch (err) { log(`[kb-work] flush for ${repo} failed (non-fatal): ${err.message}`); }
            }
        },
        /** Try every repository's queue (e.g. before the final review's bible commit). Never throws. */
        async flushAll() {
            const counts = zeroCounts();
            for (const repo of [...queues.keys()]) {
                const c = await flush(repo);
                for (const k of Object.keys(c)) counts[k] = (counts[k] || 0) + c[k];
            }
            return counts;
        },
        /** Number of KB writes still queued (all repositories, or one). */
        pendingCount(repo) {
            if (repo) return (queues.get(repo) || []).length;
            let n = 0;
            for (const q of queues.values()) n += q.length;
            return n;
        },
        /**
         * Log a WARN for every repository that still has queued writes,
         * confirmations, withdrawals or restores, listing each held write (tool
         * plus title or id) and each pending id. Idempotent:
         * the list prints at most once per client (one per sprint), so the
         * engine entry point's finally and the fatal handler can both call it.
         */
        warnPending() {
            if (warnedPending) return;
            warnedPending = true;
            for (const [repo, q] of queues) {
                if (q.length > 0) {
                    const held = q.map((op) => `${OPS[op.kind].tool} ${OPS[op.kind].subject(op.payload)}`).join(', ');
                    warn(`[kb-work] WARN: ${q.length} KB write(s) for ${repo} are still queued (maintainer busy or unreachable, or KB server unreachable or its token refused) -- not applied: ${held}`);
                }
            }
            for (const [repo, ids] of confirmations) {
                if (ids.size > 0) warn(`[kb-work] WARN: ${ids.size} confirmation(s) for ${repo} are not in a pushed bible commit${sealedReason ? ` (bible commits sealed: ${sealedReason})` : ''}: ${[...ids].join(', ')}`);
            }
            for (const [repo, byId] of withdrawalsPending) {
                if (byId.size > 0) warn(`[kb-work] WARN: ${byId.size} withdrawal(s) for ${repo} are not in a pushed bible commit${sealedReason ? ` (bible commits sealed: ${sealedReason})` : ''}: ${[...byId.keys()].join(', ')}`);
            }
            for (const [repo, ids] of restoresPending) {
                if (ids.size > 0) warn(`[kb-work] WARN: ${ids.size} restore(s) for ${repo} are not in a pushed bible commit${sealedReason ? ` (bible commits sealed: ${sealedReason})` : ''}: ${[...ids].join(', ')}`);
            }
            for (const repo of retirements) {
                if (!confirmations.has(repo) && !withdrawalsPending.has(repo) && !restoresPending.has(repo)) warn(`[kb-work] WARN: the pending bible removal(s) for ${repo} are not in a pushed bible commit${sealedReason ? ` (bible commits sealed: ${sealedReason})` : ''}`);
            }
        },
        /**
         * The review-round bible commit: apply whatever is still queued, then
         * for every repository with confirmations, withdrawals or restores, on
         * its maintainer: G-pull, kb_bible_commit (ids, withdrawals and
         * restore_ids together), G-push (see the client header for the
         * retry). A repository with none of them but a discard applied since
         * its last bible commit gets a removal-only call (ids []). A round
         * with none makes no call at all. After a FAIL verdict only
         * withdrawals and restores are committed; a no-op once fully sealed
         * (an aborted sprint). Never throws.
         * @param {string} [label] the round, for the log
         * @returns {Promise<{ committed: number, pending: number }>}
         */
        async commitRound(label = 'review round') {
            const out = { committed: 0, pending: 0 };
            if (!active) return out;
            if (sealedReason) {
                const n = pendingBibleCount();
                if (n > 0) log(`[kb-work] ${label}: bible commits are sealed (${sealedReason}) -- ${n} confirmation(s)/withdrawal(s)/restore(s) not committed`);
                return { committed: 0, pending: n };
            }
            if (confirmationsSealedReason) {
                let n = 0;
                for (const ids of confirmations.values()) n += ids.size;
                if (n > 0) log(`[kb-work] ${label}: bible confirmations are sealed (${confirmationsSealedReason}) -- ${n} confirmation(s) not committed; withdrawals and restores still commit (they take effect only if the branch merges)`);
            }
            for (const repo of [...queues.keys()]) {
                if (queues.get(repo).length > 0) await flush(repo);
            }
            const perRepo = new Map();
            dropWithdrawalRepos.clear();
            for (const repo of new Set([...confirmations.keys(), ...withdrawalsPending.keys(), ...restoresPending.keys(), ...retirements])) {
                perRepo.set(repo, await serialize(repo, () => commitRepo(repo)));
            }
            // A confirmation dropped DURING this round's bible commit (its
            // retries ran out) that the sprint had already merged queued a
            // withdrawal: commit it now, so the branch does not keep carrying
            // the drifted entry until a later round that may never come.
            for (const repo of [...dropWithdrawalRepos]) {
                dropWithdrawalRepos.delete(repo);
                if (!withdrawalsPending.has(repo) || sealedReason) continue;
                const first = perRepo.get(repo) || { committed: 0, pending: 0 };
                const again = await serialize(repo, () => commitRepo(repo));
                perRepo.set(repo, { committed: first.committed + again.committed, pending: again.pending });
            }
            for (const r of perRepo.values()) {
                out.committed += r.committed;
                out.pending += r.pending;
            }
            return out;
        },
        /**
         * Stop further bible commits. Idempotent; the first reason of each
         * kind wins.
         *
         *   seal(reason) -- an ABORTED sprint: nothing more is committed at
         *     all, and no queue is flushed.
         *   seal(reason, { confirmationsOnly: true }) -- a FAIL verdict:
         *     confirmations are no longer committed, but the final review's
         *     withdrawals and restores still are -- they are merge-gated, so a
         *     branch that never merges carries them nowhere.
         */
        seal(reason, { confirmationsOnly = false } = {}) {
            if (sealedReason) return;
            if (confirmationsOnly) {
                if (confirmationsSealedReason) return;
                confirmationsSealedReason = String(reason || 'sealed');
                let n = 0;
                for (const ids of confirmations.values()) n += ids.size;
                log(`[kb-work] bible confirmations sealed (${confirmationsSealedReason})${n > 0 ? ` -- ${n} confirmation(s) will not be committed` : ''}; withdrawals and restores still commit (they take effect only if the branch merges)`);
                return;
            }
            sealedReason = String(reason || 'sealed');
            const n = pendingBibleCount();
            log(`[kb-work] bible commits sealed (${sealedReason})${n > 0 ? ` -- ${n} confirmation(s)/withdrawal(s)/restore(s) will not be committed` : ''}`);
        },
        /** Confirmations not yet in a pushed bible commit (all repositories, or one). */
        pendingConfirmations(repo) {
            if (repo) return [...(confirmations.get(repo) || [])];
            const out = [];
            for (const ids of confirmations.values()) out.push(...ids);
            return out;
        },
        /**
         * Per repository, the confirmations not yet in a pushed bible commit,
         * for the persisted sprint analysis: [{ repo, count }] (repositories
         * with none are left out), plus why bible commits were sealed, if
         * they were.
         * @returns {{ repos: Array<{ repo: string, count: number }>, sealedReason: string|null }}
         */
        unpublishedBible() {
            const repos = [];
            for (const [repo, ids] of confirmations) if (ids.size > 0) repos.push({ repo, count: ids.size });
            return {
                repos,
                sealedReason: sealedReason || confirmationsSealedReason,
                dropped: droppedFromBible.map(droppedView),
            };
        },
        /**
         * Confirmations dropped from the bible this sprint (a reviewer refused
         * their re-verification, or the bounded retries ran out): [{ repo, id,
         * why, changed_files: [{path, reason}], maintainer, withdrawn }]. Each
         * entry stays in its maintainer's local KB; `withdrawn` is true when
         * the sprint had already merged it into the branch bible and a
         * withdrawal was queued to take it out again.
         */
        droppedConfirmations() {
            return droppedFromBible.map(droppedView);
        },
        /**
         * The sprint's last review has run: no later reviewer can re-verify
         * an id still awaiting re-verification, so each one is dropped now
         * (dropFromBible: a WARN naming it, its changed files and how to
         * retrieve it; withdrawn from the branch bible when this sprint had
         * merged it). Call it after the final review's verdicts are applied
         * and before its bible commit. Returns the dropped ids. Never throws.
         * @param {string} [label]
         * @returns {string[]}
         */
        expireReverification(label = 'final review') {
            const out = [];
            for (const [repo, byId] of [...reverifyPending]) {
                // A reviewer already re-verified an id whose kb_promote is
                // still queued (its flush failed or the maintainer was busy):
                // the bible commit applies it first, so it is not expired.
                const queuedRe = new Set((queues.get(repo) || [])
                    .filter((op) => op.kind === 'promote' && op.payload && op.payload.reverify === true)
                    .map((op) => op.payload.id));
                for (const r of [...byId.values()]) {
                    if (queuedRe.has(r.id)) continue;
                    dropFromBible(repo, r.id, `no reviewer re-verified it by the ${label}, the sprint's last review (retries exhausted)`, r.changed_files);
                    out.push(r.id);
                }
            }
            return out;
        },
        /**
         * Re-check, at the branch's current head, every bible entry this
         * sprint's bible commits merged. The ids are re-sent to
         * kb_bible_commit (which G-pulls first), so an entry whose cited
         * files changed after it was committed comes back as a basis_mismatch
         * skip. An entry that still matches merges unchanged, so nothing
         * drifted means no new bible commit. Ids withdrawn this sprint are not
         * re-sent. A no-op once any bible commit is sealed. Never throws.
         *
         * Two call sites, told apart by `noReviewLeft`:
         *
         *   - before the final review (default): a drifted entry is offered
         *     to the final reviewer for re-verification (CONFIRM: re-stamped
         *     and re-merged with the fresh basis; refusal or no verdict:
         *     withdrawn from the branch bible with a WARN).
         *   - after the sprint's LAST tree-changing commit (the harvest
         *     round's bible commit), with noReviewLeft: true: no reviewer can
         *     re-verify anything any more, so a drifted entry is dropped from
         *     the branch bible at once (dropFromBible: a WARN naming it and
         *     its changed files; the KB entry itself is neither deleted nor
         *     demoted) and the withdrawal is committed in the same call. A
         *     drifted hash is never kept and never re-stamped without a
         *     re-verification. When a repository's re-check could not reach
         *     kb_bible_commit at all, a WARN says the branch bible was not
         *     re-checked and may carry a drifted basis.
         * @param {string} [label]
         * @param {{ noReviewLeft?: boolean }} [opts]
         * @returns {Promise<{ checked: number, drifted: string[], dropped: string[], unchecked: string[] }>}
         */
        async recheckSprintBible(label = 'final head', { noReviewLeft = false } = {}) {
            const out = { checked: 0, drifted: [], dropped: [], unchecked: [] };
            if (!active || sealedReason || confirmationsSealedReason) return out;
            for (const [repo, ids] of [...sprintMerged]) {
                const recheck = [...ids].filter((id) => !withdrawnIds.has(id));
                if (recheck.length === 0) continue;
                if (!confirmations.has(repo)) confirmations.set(repo, new Set());
                for (const id of recheck) confirmations.get(repo).add(id);
                out.checked += recheck.length;
                log(`[kb-work] ${label}: re-checking ${recheck.length} bible entr(ies) this sprint committed for ${repo} against the branch head: ${recheck.join(', ')}`);
                const droppedBefore = droppedFromBible.length;
                await serialize(repo, () => commitRepo(repo));
                const inRecheck = (id) => recheck.includes(id);
                const drifted = [...(reverifyPending.get(repo) || new Map()).keys()].filter(inRecheck);
                // An id whose retries ran out during this very call was
                // already dropped inside commitRepo.
                const droppedNow = droppedFromBible.slice(droppedBefore).filter((d) => d.repo === repo && inRecheck(d.id)).map((d) => d.id);
                out.drifted.push(...drifted, ...droppedNow);
                const unchecked = [...(confirmations.get(repo) || [])].filter((id) => inRecheck(id) && !drifted.includes(id));
                if (!noReviewLeft) {
                    log(drifted.length > 0
                        ? `[kb-work] ${label}: ${drifted.length} bible entr(ies) for ${repo} drifted after this sprint committed them and are offered to the final reviewer for re-verification: ${drifted.join(', ')}`
                        : `[kb-work] ${label}: every bible entry this sprint committed for ${repo} still matches the branch head`);
                    continue;
                }
                for (const id of drifted) {
                    const r = (reverifyPending.get(repo) || new Map()).get(id);
                    dropFromBible(repo, id, `its cited files changed after this sprint committed it to the bible (${label}) and no review is left to re-verify it`, r ? r.changed_files : []);
                }
                out.dropped.push(...drifted, ...droppedNow);
                if (withdrawalsPending.has(repo) && !sealedReason) await serialize(repo, () => commitRepo(repo));
                await liftOwnTombstones(repo, [...drifted, ...droppedNow]);
                if (unchecked.length > 0) {
                    // The re-check never reached kb_bible_commit (no
                    // maintainer, maintainer busy, a failed G-pull/G-push):
                    // nothing tells whether these drifted. Leave them out of
                    // the queue so the end-of-run pending warning does not
                    // call them unpublished confirmations -- they are already
                    // on the branch bible.
                    const pending = confirmations.get(repo);
                    if (pending) { for (const id of unchecked) pending.delete(id); if (pending.size === 0) confirmations.delete(repo); }
                    out.unchecked.push(...unchecked);
                    log(`[kb-work] WARN: ${label}: could not re-check ${unchecked.length} bible entr(ies) this sprint committed for ${repo} against the branch head (kb_bible_commit was not reached -- see the lines above): ${unchecked.join(', ')}. The branch bible may carry a drifted basis for them (a cited file changed after the entry was verified); re-check each one against the branch head before this branch merges.`);
                }
                const stillPending = (withdrawalsPending.get(repo) || new Map());
                const notWithdrawn = [...drifted, ...droppedNow].filter((id) => stillPending.has(id));
                if (notWithdrawn.length > 0) {
                    log(`[kb-work] WARN: ${label}: the withdrawal of ${notWithdrawn.length} drifted bible entr(ies) for ${repo} did not reach a pushed bible commit: ${notWithdrawn.join(', ')}. The branch bible still carries them with a drifted basis (a cited file changed after the entry was verified); re-check or remove each one before this branch merges.`);
                } else if (drifted.length + droppedNow.length === 0 && unchecked.length === 0) {
                    log(`[kb-work] ${label}: every bible entry this sprint committed for ${repo} still matches the branch head`);
                }
            }
            return out;
        },
        /** Ids the final review withdrew this sprint (queued or committed), excluded from every later knowledge block. */
        withdrawnIds() {
            return [...withdrawnIds];
        },
        /**
         * Withdrawals and restores not yet in a pushed bible commit, per
         * repository: [{ repo, withdrawals: [{id, note, evidence_files}], restores: [id] }].
         */
        pendingWithdrawals() {
            const out = [];
            for (const repo of new Set([...withdrawalsPending.keys(), ...restoresPending.keys()])) {
                out.push({
                    repo,
                    withdrawals: [...(withdrawalsPending.get(repo) || new Map()).values()].map((w) => ({ ...w, evidence_files: [...w.evidence_files] })),
                    restores: [...(restoresPending.get(repo) || [])],
                });
            }
            return out;
        },
        /** Promotions and discards of the harvest review the KB applied: [{ kind, id, title, reason }]. */
        harvestWrites() {
            return harvestWrites.map((w) => ({ ...w }));
        },
        /** The harvest review's CONFIRMED half: { offered: id[], demoted: id[] }. */
        harvestVerdicts() {
            return { offered: [...harvestVerdicts.offered], demoted: [...harvestVerdicts.demoted] };
        },
        /**
         * The FINAL review's demotion verdicts per repository, as recorded
         * when its output was applied: [{ repo, offered, demoted, held,
         * noVerdict }] (id lists). An offered id the reviewer put in neither
         * (or both) of kb_demotions and kb_holds is in noVerdict.
         * @returns {Array<{ repo: string, offered: string[], demoted: string[], held: string[], noVerdict: string[] }>}
         */
        demotionVerdicts() {
            return [...demotionVerdicts].map(([repo, v]) => ({
                repo, offered: [...v.offered], demoted: [...v.demoted], held: [...v.held], noVerdict: [...v.noVerdict],
            }));
        },
        /**
         * What the final review's demotions mean for the PR body, per
         * repository, merged: { withdrawn: [{id, title, note}], notRecorded:
         * [{id, title, note}], noVerdict: id[], kept: n, restored: n, refused:
         * [{id, reason}], notPushed: id[] }, or null when nothing was ever
         * offered and no capture was refused. `notPushed` lists withdrawals still not in a pushed bible
         * commit; `notRecorded` lists demotions kb_bible_commit answered
         * without admitting (they stay CONFIRMED); `restored` counts the ids
         * kb_bible_commit reported restored, not the holds that asked for it.
         * `captureRefusals` ({ rule: n }, present when any) counts the
         * captures the capture lint refused this sprint.
         */
        kbChangesReport() {
            return buildKbChangesReport();
        },
        /**
         * Call after the sprint branch push at publish, before the PR body is
         * built: settles restores that the push landed (see settlePublishedRestores).
         * @returns {Promise<string[]>}
         */
        branchPublished() {
            return settlePublishedRestores();
        },
        /**
         * The PR body's "KB changes on merge" report, at publish and at
         * abort: kbChangesReport() merged with the withdrawn tombstones each
         * repository's sprint branch carries over its base (read on its
         * maintainer, independently of any offer), so a withdrawal an earlier
         * run on this branch committed is reported even when this run offered
         * nothing (loop off, a support gap, an abort before the final review,
         * more tombstones than the offer cap). Adds `carried: [{id, title,
         * note, kept, restoreNotPushed?}]` -- a branch tombstone this run
         * neither withdrew nor restored (`kept`: held this run, restore not
         * on the branch; `restoreNotPushed`: the restore is committed on the
         * maintainer but not pushed, so the remote branch keeps it) -- and
         * `unreadable: [{repo, member, error}]` for a branch bible that could
         * not be read. A carried id is never in `noVerdict` or `notRecorded`
         * (it is withdrawn on merge). Null when there is nothing to report.
         * Never throws.
         * @returns {Promise<object|null>}
         */
        async kbChangesOnMerge() {
            return mergeCarriedWithdrawals(buildKbChangesReport(), await readCarriedWithdrawals());
        },
        /**
         * The per-offering record: [{ repo, offered, verdicts: { id: verdict } }]
         * (verdict: demote | holds | none | refused:<why>). Survives a resume
         * when the caller passes the same opts.offeringRecord Map.
         */
        offeringRecord() {
            return [...offeringRecord].map(([repo, r]) => ({ repo, offered: [...r.offered], verdicts: Object.fromEntries(r.verdicts) }));
        },
        /**
         * The maintainer member record a reviewer's KB reads and judgements
         * go to (its repository's maintainer, or the sprint's only one), or null.
         */
        maintainerRecordFor(member) {
            const m = reviewMaintainerFor(memberNameOf(member));
            return m ? m.record : null;
        },
        /**
         * apra-fleet-0ef: the INFERRED entries this reviewer may promote.
         *
         * The engine's contract is "judgment belongs to the role, execution
         * belongs here" -- the reviewer returns `kb_promotions:[{id, reason}]`
         * and `apply()` calls kb_promote. But an entry id exists only inside
         * the KB, so without a list the reviewer could never name one and
         * `kb_promotions` stayed empty. (kb_captures works without it because a
         * capture needs no pre-existing id.) This is the missing input: the
         * engine reads the candidates and hands them to the reviewer in its
         * prompt. That list also bounds the judgement: an id not offered is
         * refused, whatever the reviewer finds with its own kb_query reads.
         *
         * Best-effort by design -- a cold or unreachable KB must degrade to
         * "nothing to promote", never fail the review dispatch.
         *
         * D6 IN-SPRINT PING-PONG GUARD. Without this, an entry the reviewer
         * demoted in round N is offered right back for promotion in round
         * N+1 -- promotionCandidates' own in-window filter admits it (an
         * INFERRED entry created this sprint still matches, whether it got
         * there by a fresh capture or by a demotion of a CONFIRMED one), and
         * nothing has changed about it to re-judge. An entry wasDemotedThisSprint
         * (its demoted_at falls at or after sprintStartMs()) is excluded when
         * demotionBasisUnchanged is true for it -- i.e. unless at least one
         * of its cited files now hashes differently from the
         * demoted_basis_hashes snapshot taken at demote time (currentFileHashes,
         * read ONLY for the files these candidates actually cite, never
         * recomputed from scratch). A changed basis is new evidence, so that
         * entry stays offered. The guard runs HERE, at offering time -- a
         * ping-ponged id is never in the candidate block apply() later checks
         * offeredCandidates against, never merely refused there.
         *
         * `anyAge` (the harvest review) also admits captures from EARLIER
         * sprints: this sprint's come first, then older ones in rotation.
         */
        async promotionCandidates(member, { anyAge = false, limit = KB_MAX_PROMOTION_CANDIDATES } = {}) {
            // The candidates live in the reviewer's repository MAINTAINER's KB
            // (every KB write is routed there), tagged member:<maintainer uuid>
            // by its MEMBER session. Without a maintainer there is no session
            // to read them from; refuse rather than read some other KB (the
            // apra-fleet-tm7 repo-blindness class).
            const target = active ? reviewMaintainerFor(memberNameOf(member)) : null;
            if (!target) return [];
            // Replace (never accumulate) this review scope's offered set up
            // front, so a failed read leaves nothing offered from a prior round.
            offeredCandidates.set(target.repo, new Set());
            offeredReverify.set(target.repo, new Set());
            // Writes still queued for this repository (a capture from this
            // very round) get their chance to land before the read.
            if (queues.has(target.repo)) await flush(target.repo);
            // RE-VERIFICATION CANDIDATES ride along: CONFIRMED ids a bible
            // commit skipped with basis_mismatch (a file they cite changed
            // after they were confirmed). Each row is marked reverify: true
            // and names the changed files; kbPromotionBlock renders them as
            // their own block. Offered even when the INFERRED read fails.
            // An entry whose judgement is still queued (the flush above could
            // not run it) is already decided: never offer it a second time.
            const queuedIds = new Set((queues.get(target.repo) || []).filter((op) => op.kind !== 'capture').map((op) => op.payload.id));
            const withReverify = (rows) => {
                const pendingRe = reverifyPending.get(target.repo);
                if (!pendingRe || pendingRe.size === 0) return rows;
                const seen = new Set(rows.map((e) => e.id));
                const extra = [];
                for (const r of pendingRe.values()) {
                    if (seen.has(r.id) || withdrawnIds.has(r.id) || queuedIds.has(r.id)) continue;
                    const d = entryDetails.get(r.id) || {};
                    extra.push({
                        id: r.id,
                        ...(typeof d.title === 'string' ? { title: d.title } : {}),
                        ...(typeof d.summary === 'string' ? { summary: d.summary } : {}),
                        ...(Array.isArray(d.source_files) ? { source_files: [...d.source_files] } : {}),
                        changed_files: r.changed_files.map((f) => ({ ...f })),
                        reverify: true,
                    });
                }
                if (extra.length === 0) return rows;
                offeredReverify.set(target.repo, new Set(extra.map((e) => e.id)));
                log(`[kb-work] re-verification candidates offered to the reviewer for ${target.repo}: ${extra.map((e) => `${e.id} [changed: ${describeDrift(e.changed_files)}]`).join(', ')}`);
                return [...rows, ...extra];
            };
            try {
                const res = await memberCall(target.record, 'kb_query', {
                    tag: `member:${target.record.id}`,
                    confidence: ['INFERRED'],
                    limit: anyAge ? KB_DEMOTION_READ_LIMIT : KB_MAX_PROMOTION_CANDIDATES,
                });
                if (isToolError(res)) {
                    log(`[kb-work] kb_query for promotion candidates rejected on maintainer '${target.member}' (non-fatal): ${toolErrorText(res)}`);
                    return withReverify([]);
                }
                const parsed = parseResult(res);
                const results = parsed && Array.isArray(parsed.l1_results) ? parsed.l1_results
                    : (parsed && Array.isArray(parsed.results) ? parsed.results : []);
                // The sprint window: only entries captured during THIS sprint
                // are this sprint's to judge. An entry whose created_at cannot
                // be read cannot be shown to be in the window.
                const since = sprintStartMs();
                const inWindow = (e) => {
                    if (since === null) return true;
                    const t = typeof e.created_at === 'string' ? Date.parse(e.created_at) : NaN;
                    return Number.isFinite(t) && t >= since;
                };
                const eligible = results
                    // promote() refuses type='user-directive' outright (activation
                    // is human-terminal, CLI-only), so offering one as a candidate
                    // can only produce a guaranteed refusal.
                    .filter((e) => e && typeof e.id === 'string' && e.type !== 'user-directive' && !queuedIds.has(e.id) && (anyAge || inWindow(e)));
                // D6 ping-pong guard (see the method comment): only entries
                // demoted THIS sprint are even candidates for exclusion, and
                // only a disk re-hash can tell whether their basis moved on
                // since. Reading is bounded to exactly the files THESE
                // candidates cite -- never every file in the repository --
                // and skipped entirely when there is nothing to check or no
                // callback wired, so the common case (no in-sprint demotion)
                // costs nothing extra.
                // The same guard covers a promotion the KB server deferred: the
                // judgement stands until a file it was made against changes.
                const deferred = deferredBasis.get(target.repo) || new Map();
                const basisOf = (e) => (deferred.has(e.id) ? deferred.get(e.id) : e.demoted_basis_hashes);
                const pingPonged = eligible.filter((e) => deferred.has(e.id) || wasDemotedThisSprint(e, since));
                // A deferred entry with no recorded hashes cannot be shown to
                // have changed: the judgement stands.
                const unchanged = new Set(pingPonged.filter((e) => deferred.has(e.id) && Object.keys(basisOf(e)).length === 0).map((e) => e.id));
                if (pingPonged.length > 0 && typeof currentFileHashes === 'function') {
                    const files = new Set();
                    for (const e of pingPonged) for (const f of Object.keys(basisOf(e) || {})) files.add(f);
                    if (files.size > 0) {
                        try {
                            const current = await currentFileHashes(target.member, [...files]);
                            for (const e of pingPonged) {
                                if (demotionBasisUnchanged(basisOf(e), current)) unchanged.add(e.id);
                            }
                        } catch (err) {
                            log(`[kb-work] could not re-hash the in-sprint ping-pong basis on maintainer '${target.member}' (non-fatal, nothing excluded): ${err.message}`);
                        }
                    }
                }
                const judgeable = eligible.filter((e) => !unchanged.has(e.id));
                const ordered = anyAge
                    ? [...judgeable.filter(inWindow), ...rotateForHarvest(judgeable.filter((e) => !inWindow(e)), since)]
                    : judgeable;
                const offered = ordered.slice(0, limit);
                offeredCandidates.set(target.repo, new Set(offered.map((e) => e.id)));
                for (const e of offered) {
                    entryDetails.set(e.id, {
                        ...(typeof e.title === 'string' ? { title: e.title } : {}),
                        ...(typeof e.summary === 'string' ? { summary: e.summary } : {}),
                        ...(Array.isArray(e.source_files) ? { source_files: [...e.source_files] } : {}),
                    });
                }
                return withReverify(offered);
            } catch (err) {
                log(`[kb-work] could not read promotion candidates from maintainer '${target.member}' (non-fatal): ${err.message}`);
                return withReverify([]);
            }
        },
        /**
         * The CONFIRMED entries the FINAL reviewer may demote, offered at the
         * final review only (a round review gets none).
         *
         * Mirrors promotionCandidates in every structural respect it shares
         * with it -- reviewMaintainerFor to resolve the reviewer's repository
         * MAINTAINER (refusing rather than reading some other KB when there is
         * none), replacing (never accumulating) the offered set up front so a
         * failed read leaves nothing offered, and flushing any writes still
         * queued for that repository before the read.
         *
         * FEATURE DETECTION. A demotion is recorded as a withdrawal in the
         * branch's bible commit and applied by kb_import after the merge, so
         * the maintainer's session must list kb_capabilities and its routes
         * must include `withdraw` (withdrawalSupportGap). When either is
         * missing, nothing is offered and a WARN names the maintainer and
         * what is missing.
         *
         * THE READ. Every CONFIRMED entry citing a file changed on the branch,
         * not only the maintainer's own: buildBibleDemotionCandidateQuery
         * (the branch's bible view, file-filtered) merged with
         * buildDemotionCandidateQuery (the maintainer's own CONFIRMED rows not
         * in the bible yet). Both reads are wide (stale and
         * contradiction-flagged rows included -- the ones most worth
         * re-checking) and limited to KB_DEMOTION_READ_LIMIT, not the offer
         * cap.
         *
         * THEN FILTER, THEN CAP, in that order. Eligibility
         * (isDemotableCandidate) and changed-file relevance run over the WHOLE
         * read; only the survivors are capped at KB_MAX_DEMOTION_CANDIDATES.
         *
         * SCOPE. `sprintChangedFiles` gives the CUMULATIVE baseBranch...branch
         * diff, computed after a fetch/fast-forward merge. `opts.scope` must be
         * 'sprint' (the default); any other value offers nothing. An empty
         * changed-file set offers nothing.
         *
         * Best-effort like every other KB read here: no maintainer, an
         * unreachable one, no changed-files callback wired, a diff that could
         * not be computed, or an erroring/rejecting kb_query all degrade to []
         * and must never fail the final review dispatch.
         *
         * @param {object} member
         * @param {{ scope?: 'sprint' }} [opts]
         * @returns {Promise<object[]>}
         */
        async demotionCandidates(member, { scope = 'sprint' } = {}) {
            if (!demotionLoopOn) {
                log("[kb-work] reviewer demotion loop is disabled by the kb_demotion_loop setting ('off'): offering no demotion candidates.");
                offeredDemotions.clear();
                for (const r of reportedWrongEntries()) {
                    log(`[kb-work] reported-wrong entry ${r.id} not offered to the final review: the kb_demotion_loop setting is 'off'`);
                }
                return [];
            }
            // Demotion candidates are offered at the FINAL review only: a
            // round review judges one round's diff, and a demotion recorded
            // mid-sprint could be invalidated by a later round. Any other
            // scope is a wiring bug -- degrade to nothing, never to a guess.
            if (scope !== 'sprint') {
                log(`[kb-work] demotion candidates requested with scope '${scope}' (non-fatal): only the final review ('sprint') is offered demotion candidates -- offering none.`);
                return [];
            }
            const changedFilesFor = sprintChangedFiles;
            const scopeLabel = "this sprint's cumulative";
            const target = active ? reviewMaintainerFor(memberNameOf(member)) : null;
            if (!target) return [];
            // Replace (never accumulate) the offered set up front, so a
            // failed read leaves nothing offered from an earlier call.
            offeredDemotions.set(target.repo, new Set());
            demotionOfferOpen.add(target.repo);
            // Writes still queued for this repository (a capture or a
            // promotion/discard from this very round) get their chance to
            // land before the read, same as promotionCandidates.
            if (queues.has(target.repo)) await flush(target.repo);
            if (typeof changedFilesFor !== 'function') return [];
            // Same isBusy/inFlight bracket flushRepo and commitRepo use: the
            // read below G-pulls the maintainer's checkout and runs git and
            // kb_query there, so it must neither start while a dispatch is
            // running on the maintainer nor run concurrently with one that
            // starts mid-read (dispatchStarted() awaits the inFlight entry).
            // Taken AFTER flush() above, which brackets itself.
            if (isBusy(target.member)) {
                log(`[kb-work] maintainer '${target.member}' is mid-dispatch -- no pull and no demotion candidate read over ${scopeLabel} changed files for ${target.repo}; offering none`);
                return [];
            }
            let release;
            inFlight.set(target.member, new Promise((r) => { release = r; }));
            try {
                return await readDemotionCandidates(target, changedFilesFor, scopeLabel);
            } finally {
                inFlight.delete(target.member);
                release();
            }
        },
        /**
         * The HARVEST review's offer: the entries the harvester may correct,
         * the way it corrects the docs. Two kinds, bounded together
         * (KB_HARVEST_REVIEW_LIMIT):
         *  - promotions: INFERRED captures nobody judged -- this sprint's
         *    first (the final review's own captures included, which no
         *    reviewer ever sees), then older ones in rotation -- plus any
         *    CONFIRMED entry awaiting re-verification;
         *  - demotions: CONFIRMED entries of the repository's bible in
         *    rotation, whether or not this sprint touched the files they cite.
         *    Entries this sprint already judged (offered to the final review,
         *    withdrawn, or confirmed this sprint) are left out.
         * The harvester only proposes: apply() accepts the offered ids and
         * nothing else, and a demotion is a merge-carried withdrawal like the
         * final review's. What the harvester captures in the same output has
         * no id yet, so it can never judge its own captures.
         *
         * Nothing is offered when the KB review switch (kb_demotion_loop) is
         * off, or after a FAIL verdict or an abort (confirmations are sealed).
         * Best-effort like every other KB read: it never fails the harvest.
         *
         * @param {object|string} member the harvester's member
         * @returns {Promise<{ promotions: object[], demotions: object[] }>}
         */
        async harvestCandidates(member) {
            const none = { promotions: [], demotions: [] };
            harvestOffers.clear();
            if (!demotionLoopOn) {
                log("[kb-work] harvest review: the kb_demotion_loop setting is 'off' -- offering the harvester no entries.");
                return none;
            }
            if (sealedReason || confirmationsSealedReason) {
                log(`[kb-work] harvest review: ${sealedReason || confirmationsSealedReason} -- offering the harvester no entries.`);
                return none;
            }
            const target = active ? reviewMaintainerFor(memberNameOf(member)) : null;
            if (!target) return none;
            try {
                const promotable = await this.promotionCandidates(member, { anyAge: true, limit: KB_HARVEST_REVIEW_LIMIT });
                const reverify = promotable.filter((e) => e.reverify === true);
                const inferred = promotable.filter((e) => e.reverify !== true);
                const demotable = await readHarvestDemotionCandidates(target);
                const share = splitHarvestBudget(inferred.length, demotable.length);
                const promotions = inferred.slice(0, share.promotions);
                const demotions = demotable.slice(0, share.demotions);
                offeredCandidates.set(target.repo, new Set(promotions.map((e) => e.id)));
                for (const e of demotions) harvestVerdicts.offered.add(e.id);
                harvestOffers.set(target.repo, new Map(demotions.map((e) => [e.id, typeof e.title === 'string' ? e.title : ''])));
                if (promotions.length + reverify.length + demotions.length > 0) {
                    log(`[kb-work] harvest review for ${target.repo}: offering the harvester ${promotions.length} INFERRED, ${reverify.length} re-verification and ${demotions.length} CONFIRMED entr(ies)`);
                }
                return { promotions: [...promotions, ...reverify], demotions };
            } catch (err) {
                log(`[kb-work] harvest review: could not read candidates for ${target.repo} (non-fatal): ${errText(err)}`);
                offeredCandidates.set(target.repo, new Set());
                offeredReverify.set(target.repo, new Set());
                return none;
            }
        },
        /**
         * KB audit follow-up: the per-dispatch, relevance-ranked read.
         *
         * primeAll() runs ONCE per member at sprint start with no hints, so
         * every role received the same handful of entries no matter what it was
         * about to work on -- and kb_query went unused by this engine entirely.
         * This asks the KB what it knows about THIS dispatch, using the terms
         * the engine already holds (bead ids and their titles).
         *
         * `expand_related` is what finally reads the KB's own graph. The KB has
         * been writing `refines` and `contradiction_of` edges since AUDN
         * shipped and traversing none of them: 554 edges, 0 reads. A role about
         * to act on an entry is precisely who needs to know that entry has a
         * newer framing -- a CONFIRMED refinement arrives as a related claim.
         *
         * Only CONFIRMED, undisputed entries are requested and kept (see
         * isInjectableKbEntry). A contradiction pair is excluded on BOTH sides
         * rather than shown as a dispute: confidence tier does NOT track
         * correctness across a contradiction chain (the warehouse chain-A
         * shape, where the incorrect entry outranks both of its corrections),
         * so neither side is safe to hand a role as knowledge until the pair is
         * resolved.
         *
         * Best-effort, like every other KB read here: no member, no terms, a
         * cold KB or an unreachable one all degrade to "no knowledge", never to
         * a failed dispatch.
         */
        async relevantKnowledge(member, hints) {
            return (await this.knowledgeFor(member, hints)).entries;
        },
        /**
         * The per-dispatch read behind the KNOWLEDGE BANK block: the entries
         * AND the source they really came from.
         *
         * Read from the repository's kb_maintainer through memberCall -- never
         * from the dispatched member (whose own KB may be cold, absent or on
         * a different checkout) and never from the orchestrator session. A
         * client built without a maintainer selector (unit-test seam) reads as
         * the member it is given.
         *
         * `hints` is either a bare term list or {terms, hintSymbols,
         * hintModules} (kb-hints.mjs roleHints). Order: kb_query on the
         * terms; when that finds nothing, kb_session_prime ranked by
         * hint_symbols/hint_modules; when that finds nothing too, NOTHING --
         * there is deliberately no fall-back to an arbitrary set.
         *
         * @returns {Promise<{ entries: object[], source: 'query'|'prime' }>}
         */
        async knowledgeFor(member, hints) {
            const h = Array.isArray(hints)
                ? { terms: hints, hintSymbols: [], hintModules: [] }
                : { terms: [], hintSymbols: [], hintModules: [], ...(hints || {}) };
            const strs = (v) => (Array.isArray(v) ? v.filter((t) => typeof t === 'string' && t.trim()) : []);
            const terms = strs(h.terms);
            const hintSymbols = strs(h.hintSymbols);
            const hintModules = strs(h.hintModules);
            const nothing = { entries: [], source: terms.length > 0 || hintSymbols.length + hintModules.length === 0 ? 'query' : 'prime' };
            if (!active || !member) return nothing;
            if (terms.length === 0 && hintSymbols.length === 0 && hintModules.length === 0) return nothing;
            const target = readTarget(member);
            if (!target) {
                log(`[kb-work] no kb_maintainer to read knowledge from for ${memberLabel(member)} -- no knowledge this dispatch`);
                return nothing;
            }
            // An entry the final review withdrew this sprint is no longer
            // knowledge the engine vouches for: it never reaches a later
            // dispatch's block (the harvest included), merged or not.
            const notWithdrawn = (list) => list.filter((e) => !withdrawnIds.has(e.id));
            if (terms.length > 0) {
                const queried = notWithdrawn(await queryEntries(target, terms.join(' ')));
                if (queried.length > 0) return { entries: queried, source: 'query' };
            }
            if (hintSymbols.length > 0 || hintModules.length > 0) {
                const primed = notWithdrawn(await primeEntries(target, hintSymbols, hintModules));
                if (primed.length > 0) return { entries: primed, source: 'prime' };
            }
            return nothing;
        },
        /**
         * Vet a role's KB work and route it to the producing member's
         * repository maintainer: queued per repository, then applied in the
         * maintainer's MEMBER session after a G-pull (see the client header).
         * `member` names the member whose dispatch produced `result` (a member
         * record or a bare name); it decides WHICH repository, never which
         * session -- no write is ever sent to it unless it is the maintainer.
         *
         * @returns {Promise<{captured: number, promoted: number, discarded: number, demoted: number, refused: number}>}
         *   counts of the writes applied by this call's flush (writes left
         *   queued for a busy or unreachable maintainer are not counted).
         */
        async apply(role, member, result) {
            // The harvester judges only while its harvest review offer is open.
            const harvestRepo = role === ROLE_HARVESTER && harvestOffers.size > 0
                ? (reviewMaintainerFor(memberNameOf(member)) || {}).repo : undefined;
            const harvestOffer = harvestRepo ? harvestOffers.get(harvestRepo) : undefined;
            const vetted = vetKbWork(role, result, { mayJudge: KB_PROMOTER_ROLES.has(role) || harvestOffer !== undefined });
            const { captures, promotions, discards, refused } = vetted;
            let demotions = vetted.demotions;
            let holds = holdIdsOf(role, result);
            if (!demotionLoopOn && demotions.length > 0) {
                log(`[kb-work] reviewer demotion loop is disabled by the kb_demotion_loop setting ('off'): ${demotions.length} demotion(s) from ${role} dropped, no withdrawal recorded.`);
                demotions = [];
            }
            if (!demotionLoopOn) holds = [];
            // Demotions and holds are judged at the FINAL review only. A
            // verdict from a review that was offered no demotion candidates
            // (a round review) is logged and dropped; the final review's
            // verdicts are resolved against its offer (resolveDemotionVerdicts).
            const reviewRepo = (demotions.length > 0 || holds.length > 0 || demotionOfferOpen.size > 0)
                ? (reviewMaintainerFor(memberNameOf(member)) || null) : null;
            let extraRefused = 0;
            let withdrawalsQueued = 0;
            if (harvestOffer !== undefined) {
                const accepted = demotions.filter((d) => harvestOffer.has(d.id));
                for (const d of demotions) {
                    if (harvestOffer.has(d.id)) continue;
                    log(`[kb-work] refused -- ${role}: demotion ${d.id} not in this dispatch's candidate block`);
                    extraRefused += 1;
                }
                if (accepted.length > 0) {
                    // Recorded next to the final review's verdicts, so the PR
                    // body lists what merging withdraws whoever proposed it.
                    const rec = recordFor(harvestRepo);
                    const det = detailFor(rec);
                    for (const d of accepted) {
                        harvestVerdicts.demoted.add(d.id);
                        rec.offered.add(d.id);
                        rec.verdicts.set(d.id, 'demote');
                        det.titles.set(d.id, harvestOffer.get(d.id));
                        det.notes.set(d.id, d.reason);
                        log(`[kb-work] demote ${d.id} (${role}): ${d.reason}`);
                    }
                    withdrawalsQueued = queueWithdrawals(harvestRepo, accepted, [], 'harvest review');
                }
                demotions = [];
                harvestOffers.delete(harvestRepo);
            }
            if (reviewRepo && demotionOfferOpen.has(reviewRepo.repo) && KB_PROMOTER_ROLES.has(role)) {
                const resolved = resolveDemotionVerdicts(role, reviewRepo.repo, demotions, holds);
                extraRefused += resolved.refused;
                // No kb_demote: a demotion becomes a withdrawal and a hold a
                // restore, both carried by the next bible commit on the sprint
                // branch, so they take effect only if the branch merges.
                withdrawalsQueued = queueWithdrawals(reviewRepo.repo, resolved.accepted, resolved.held);
                demotions = [];
            } else if (demotions.length > 0 || holds.length > 0) {
                log(`[kb-work] ${role}: ${demotions.length} kb_demotions and ${holds.length} kb_holds from a review that was offered no demotion candidates -- demotions are judged at the final review only; logged and dropped: ${[...demotions.map((d) => d.id), ...holds].join(', ')}`);
                extraRefused += demotions.length + holds.length;
                demotions = [];
            }

            for (const r of refused) log(`[kb-work] refused -- ${r}`);
            for (const t of vetted.truncated) log(`[kb-work] truncated -- ${t}`);
            for (const rule of vetted.lintRefused) captureLintRefusals.set(rule, (captureLintRefusals.get(rule) || 0) + 1);
            // Log every promotion with its stated evidence BEFORE attempting it.
            // This log is the audit trail the bible never had.
            for (const p of promotions) log(`[kb-work] promote ${p.id} (${role}): ${p.reason}`);
            for (const d of discards) log(`[kb-work] discard ${d.id} (${role}): ${d.reason}`);

            // `demoted` counts the withdrawals this call queued for the bible.
            const done = (counts) => ({ ...counts, demoted: counts.demoted + withdrawalsQueued, refused: refused.length + extraRefused });
            if (captures.length === 0 && promotions.length === 0 && discards.length === 0) return done(zeroCounts());
            const dropped = `${captures.length} capture(s), ${promotions.length} promotion(s) and ${discards.length} discard(s) dropped`;

            const producer = memberNameOf(member);
            // Without a resolved member there is no repository the writes
            // belong to -- the tm7 defect. Refuse rather than guess.
            if (!active || !producer) {
                log(`[kb-work] WARN: no member resolved for ${role} -- ${dropped}`);
                return done(zeroCounts());
            }
            const sel = selector();
            const nonRepo = !!(sel && typeof sel.isNonRepoMember === 'function' && sel.isNonRepoMember(producer));
            // A capture belongs to the PRODUCER's repository: a member whose
            // work folder is not a repository has none, so its captures are
            // dropped. Review judgements (CONFIRM/DISCARD) act on
            // candidates read from the reviewer's maintainer
            // (reviewMaintainerFor), so they follow the same resolution as
            // the candidate read.
            let target = null;
            if (captures.length > 0) {
                if (nonRepo) {
                    log(`[kb-work] WARN: member '${producer}' (${role}): work folder is not a repository -- ${captures.length} capture(s) dropped`);
                } else {
                    target = maintainerFor(producer);
                    if (target) {
                        for (const c of captures) enqueue(target.repo, 'capture', role, c);
                    } else {
                        log(`[kb-work] WARN: no kb_maintainer for member '${producer}' (${role}) -- ${captures.length} capture(s) dropped`);
                    }
                }
            }
            const repos = new Set(target ? [target.repo] : []);
            if (promotions.length > 0 || discards.length > 0) {
                const review = reviewMaintainerFor(producer);
                if (review) {
                    // Only ids offered in this dispatch's candidate block may be
                    // judged; anything else is refused before any kb_* call.
                    // (Demotions are resolved against their OWN offered set in
                    // resolveDemotionVerdicts, never the promotion one.)
                    const offered = offeredCandidates.get(review.repo) || new Set();
                    const reOffered = offeredReverify.get(review.repo) || new Set();
                    const inBlock = (kind, x, offeredSet) => {
                        if (offeredSet.has(x.id)) return true;
                        log(`[kb-work] refused -- ${role}: ${kind} ${x.id} not in this dispatch's candidate block`);
                        extraRefused += 1;
                        return false;
                    };
                    // A re-verification candidate: CONFIRM re-promotes it
                    // (kb_promote re-stamps the basis) and puts it back on
                    // the bible queue; a refusal drops it from the bible
                    // queue only -- never kb_invalidate, never a demote.
                    for (const p of promotions) {
                        if (reOffered.has(p.id)) enqueue(review.repo, 'promote', role, { ...p, reverify: true });
                        else if (inBlock('promotion', p, offered)) enqueue(review.repo, 'promote', role, p);
                    }
                    for (const d of discards) {
                        if (reOffered.has(d.id)) {
                            const r = (reverifyPending.get(review.repo) || new Map()).get(d.id);
                            dropFromBible(review.repo, d.id, `the ${role} refused its re-verification: ${d.reason}`, r ? r.changed_files : []);
                        } else if (inBlock('discard', d, offered)) enqueue(review.repo, 'discard', role, d);
                    }
                    repos.add(review.repo);
                } else {
                    log(`[kb-work] WARN: no kb_maintainer for member '${producer}' (${role}) -- ${promotions.length} promotion(s) and ${discards.length} discard(s) dropped`);
                }
            }
            const counts = zeroCounts();
            for (const repo of repos) {
                const c = await flush(repo);
                for (const k of Object.keys(c)) counts[k] = (counts[k] || 0) + c[k];
            }
            return done(counts);
        },
    };
}

/**
 * apra-fleet-e28 / KB trust pipeline Phase 2: KB priming for the fleet-sprint
 * engine, which had none -- it lived only in the Claude workflow copy.
 *
 * `callTool` (the orchestrator's own session, used only for member_detail) and
 * `memberCall` (member-call.mjs: a MEMBER-scoped session on that member) are
 * injected, so this stays transport-agnostic and unit-testable without a live
 * fleet server.
 *
 * WHY PER MEMBER, NOT PER SPRINT: this engine has no repo of its own. It
 * coordinates members by name and branch; the repo lives on each member's side,
 * possibly on a different host at a different path. A kb_* call operates on
 * the CALLING SESSION's own KB -- a member session resolves that member's
 * registered work folder -- so each member is primed through its own member
 * session. Priming through the orchestrator's session would read whichever
 * repo the fleet server sits in (the apra-fleet-tm7 / apra-fleet-3zl
 * repo-blindness defect). member_detail supplies the member's id and type
 * (what memberCall needs) and its work folder.
 *
 * Best-effort throughout, matching the reservation client's precedent: a member
 * that cannot be resolved, or whose prime call fails, is logged and skipped. A
 * sprint must not fail because the KB is cold -- priming is an optimisation,
 * and every role contract's Step 0 already degrades gracefully when the KB
 * tools are unavailable.
 *
 * @param {{ callTool?: (name: string, args: object) => Promise<any>, memberCall?: (member: object, name: string, args: object) => Promise<any>, members?: string[], maintainers?: object|Function, baseBranch?: string, log?: Function }} opts
 * @returns {{ primeAll: () => Promise<{primed: number, skipped: number}> }}
 */

export function createKbPrimingClient(opts = {}) {
    const { callTool, memberCall, members = [], log = () => {} } = opts;
    // Adds a logged warning to the run's list (sprint-events.mjs).
    const addWarning = typeof opts.addWarning === 'function' ? opts.addWarning : () => {};
    const warn = (line) => { log(line); addWarning(line); };
    // A repository with no knowledge file or no knowledge bank is normal:
    // logged, but not a warning.
    const noKnowledge = (err) => /E-BIBLE-NOT-FOUND|bible file not found|E-SELF-NO-WORKFOLDER|E-SELF-NOT-A-REPO|E-SELF-NO-REMOTE/.test(String(err && err.message));
    // A plain branch name only (it becomes refs/remotes/origin/<base>).
    const baseBranch = (typeof opts.baseBranch === 'string' && /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/.test(opts.baseBranch) && !opts.baseBranch.includes('..'))
        ? opts.baseBranch : null;
    const maintainerSel = () => {
        const m = typeof opts.maintainers === 'function' ? opts.maintainers() : opts.maintainers;
        return (m && typeof m.maintainerForMember === 'function') ? m : null;
    };
    /**
     * Null when `target`'s kb_import accepts `ref`, as its tools/list
     * advertises -- a local member included (the separately running local
     * apra-fleet server can be an older build). Otherwise why not, for the
     * WARN: tools/list could not be read (no listTools, a failed call, an
     * unreadable answer) is told apart from a server whose kb_import lacks
     * `ref` (an older version). Any doubt skips the import.
     */
    async function importRefGap(target) {
        if (typeof opts.listTools !== 'function') return 'its tools cannot be listed (no member session channel)';
        // Tolerant of every answer shape; an unparseable answer is retried
        // once and then WARNed with the raw answer -- the caller WARNs the
        // skip itself, so the import is never skipped silently.
        const read = await readToolsList(opts.listTools, target, { log, prefix: '[kb-prime]', memberName: target && target.name });
        if (read.error) return `its tools could not be listed (${read.error && read.error.message ? read.error.message : String(read.error)})`;
        if (!read.tools) return 'its tools/list answer was unreadable';
        const tools = read.tools;
        const imp = tools.find((t) => t && t.name === 'kb_import');
        const props = imp && imp.inputSchema && imp.inputSchema.properties;
        if (props && typeof props === 'object' && Object.prototype.hasOwnProperty.call(props, 'ref')) return null;
        return "its kb_import has no 'ref' (older version; upgrade apra-fleet on that member)";
    }
    /** maintainer record id -> entries primed there (a repository is imported and primed once). */
    const primedByTarget = new Map();
    const active = typeof callTool === 'function' && typeof memberCall === 'function' && members.length > 0;

    function parseResult(result) {
        if (result && typeof result === 'string') { try { return JSON.parse(result); } catch { return null; } }
        if (result && Array.isArray(result.content) && result.content[0] && typeof result.content[0].text === 'string') {
            try { return JSON.parse(result.content[0].text); } catch { return null; }
        }
        return (result && typeof result === 'object') ? result : null;
    }

    async function resolveMember(member) {
        // apra-fleet-n78: format:'json' is REQUIRED. member_detail defaults to
        // 'compact', whose renderer emits no folder at all -- `folder` is set only
        // on the json path (src/tools/member-detail.ts). Omitting it made this
        // return null for every member, so the KB was never primed for anyone.
        const detail = parseResult(await callTool('member_detail', { member_name: member, format: 'json' }));
        const d = detail && (detail.member && typeof detail.member === 'object' ? { ...detail.member, ...detail } : detail);
        const folder = d && d.folder;
        const id = d && d.id;
        return {
            folder: (typeof folder === 'string' && folder.length > 0) ? folder : null,
            // The record memberCall needs: the member's id (session identity)
            // and type (local -> in-process session, remote/relay -> the member's
            // own `apra-fleet call`).
            record: (typeof id === 'string' && id.length > 0)
                ? { id, name: member, type: typeof d.type === 'string' ? d.type : undefined }
                : null,
        };
    }

    // member -> work folder, populated by primeAll(). Informational: no kb_*
    // call takes it any more (the member session resolves it server-side).
    const folders = new Map();

    // member name -> the member record memberCall needs ({id, name, type}).
    // createKbWorkClient's calls take this record, so a capture lands in the
    // KB of the member that actually did the work.
    const records = new Map();

    // member -> the entries kb_session_prime returned for that member.
    //
    // KB audit 2026-08-11: primeAll() used to `await callTool(...)` and throw
    // the result away, on the assumption that priming "warms" something the
    // role's own Step 0 would later read. It does not: prime is a pure read,
    // and a member's own KB is not where priming imports the bible (only
    // each repository's kb_maintainer is primed), so a role's own Step 0
    // kb_session_prime does not see this knowledge. Nothing consumed the
    // knowledge, which is why six sprints retrieved zero entries. Retaining the result is what
    // lets kbKnowledgeBlock() hand it to the role in its dispatch prompt --
    // the same shape of fix that made kb_promotions reachable.
    const knowledge = new Map();

    return {
        folderOf(member) {
            return folders.get(member) || null;
        },
        /** The member record ({id, name, type}) kb work for `member` runs as, or null. */
        memberOf(member) {
            return records.get(member) || null;
        },
        knowledgeOf(member) {
            return knowledge.get(member) || [];
        },
        async primeAll() {
            if (!active) return { primed: 0, skipped: members.length };
            let primed = 0;
            let skipped = 0;
            for (const member of members) {
                try {
                    const { folder, record } = await resolveMember(member);
                    if (folder) folders.set(member, folder);
                    if (!record) {
                        // No member id means no member session to scope the KB to.
                        // Priming any other way would read the fleet server's own
                        // KB, so skip instead.
                        log(`[kb-prime] could not resolve member '${member}' -- skipping (KB stays cold)`);
                        skipped++;
                        continue;
                    }
                    records.set(member, record);
                    // Knowledge is read from the repository's kb_maintainer, not
                    // the member itself. A sprint without a selector primes the
                    // member's own session (unit-test seam).
                    const sel = maintainerSel();
                    const m = sel ? sel.maintainerForMember(member) : null;
                    const target = sel ? (m && m.record ? m.record : null) : record;
                    if (!target) {
                        log(`[kb-prime] no kb_maintainer for member '${member}' -- no knowledge primed`);
                        primed++;
                        continue;
                    }
                    if (primedByTarget.has(target.id)) {
                        const shared = primedByTarget.get(target.id);
                        if (shared.length > 0) knowledge.set(member, shared);
                        primed++;
                        continue;
                    }
                    // Land the committed bible in the WARM KB before priming.
                    //
                    // Without this the bible is reachable only through
                    // kb_session_prime's cold-seed, which reads it as a FILE
                    // and caps at 5 entries -- apra-fleet's own bible holds 17,
                    // so a sprint could see at most 5 arbitrary ones and FTS
                    // could rank none of them, because they were never rows.
                    // Importing first is what gives the per-dispatch kb_query
                    // (see relevantKnowledge) anything to match against.
                    // Idempotent by id, and best-effort: a repo with no bible,
                    // or an import that rejects every entry, must not stop the
                    // prime it was meant to feed.
                    //
                    // skip_sweep IS LOAD-BEARING (audit 2026-08-12, caught by a
                    // live sprint). kb_import's post-import freshnessSweep
                    // re-judges the ENTIRE KB against this member's worktree. At
                    // sprint start that staled 16 of 17 CONFIRMED entries purely
                    // because the repo had moved on since capture, and the
                    // damage cascaded: retrieval fell to one matchable entry,
                    // the whole-bible publish attempted a 17 -> 9 truncation, and
                    // kb_list (stale=0) returned an EMPTY promotion candidate
                    // list -- reinstating apra-fleet-0ef, "kb_promote can never
                    // fire". This import exists to WARM the KB, never to audit
                    // it; prime()'s own bounded checkFreshness still guards each
                    // entry it actually returns.
                    //
                    // The import on a repository's kb_maintainer runs WITH the
                    // kb_maintainer grant. A session without the grant imports
                    // a committed bible only when the maintainer side already
                    // recorded it as trusted in the hub-side KB, so a bible
                    // this hub never saw (a fresh hub, or a bible merged in
                    // from elsewhere) would never land. The grant import is
                    // the trusted seeding path, and the bible it imports is
                    // marked trusted for every member of the repository -- so
                    // it must not come from the maintainer's work tree or
                    // HEAD. Nothing has cleaned that checkout yet: launch
                    // alignment runs only for some launch modes, branch-ensure
                    // runs after priming, and a reused local branch keeps
                    // local-only commits. The grant import therefore reads the
                    // bible committed on the base branch's remote-tracking ref
                    // (full ref name, so a local branch named origin/<base>
                    // cannot shadow it), which the server verifies against its
                    // blob id. No base branch: no grant import. A sprint
                    // without a maintainer selector (unit-test seam) imports
                    // without the grant, which never records trust.
                    try {
                        // No `path`: the session imports its OWN folder's
                        // bible (.fleet/kb-canonical.json), here at `ref`.
                        let imported = null;
                        if (!sel) {
                            imported = parseResult(await memberCall(target, 'kb_import', { skip_sweep: true }));
                        } else if (baseBranch) {
                            const ref = 'refs/remotes/origin/' + baseBranch;
                            // A maintainer's apra-fleet server (local or
                            // remote) can be older: it drops the unknown `ref`
                            // key and would grant-import (and trust) its
                            // WORK-TREE bible. Fail closed: import only when its
                            // kb_import advertises `ref`.
                            const refGap = await importRefGap(target);
                            if (!refGap) {
                                // base_branch names the base the bible must
                                // belong to: its own provenance.branch is never
                                // trusted alone to gate withdrawn tombstones
                                // (an older server ignores the key).
                                imported = parseResult(await memberCall(target, 'kb_import', { skip_sweep: true, ref, base_branch: baseBranch }, KB_MAINTAINER_CALL));
                                if (imported && imported.bible_skipped !== true && imported.bible_source !== ref) {
                                    log(`[kb-prime] WARN kb_import on '${target.name || member}' did not report reading ${ref} (bible_source ${JSON.stringify(imported.bible_source)}) -- upgrade apra-fleet on that member`);
                                }
                            } else {
                                warn(`[kb-prime] WARN bible import skipped for '${target.name || member}': ${refGap}`);
                            }
                        } else {
                            log(`[kb-prime] no base branch -- bible import skipped for '${member}' (the kb_maintainer imports only the base branch's committed bible)`);
                        }
                        if (imported && imported.bible_skipped === true) {
                            // An http project KB: the KB server is the source of
                            // truth, so the member imported nothing.
                            log(`[kb-prime] no bible import for '${member}': ${imported.reason || 'the KB is served over http'}`);
                        } else if (imported && typeof imported.imported === 'number' && imported.imported > 0) {
                            log(`[kb-prime] imported ${imported.imported} bible entr(ies) into the warm KB for '${member}'`);
                        }
                        const wline = importWithdrawalsLine(imported && imported.withdrawals);
                        if (wline) log(`[kb-prime] merged withdrawals for '${member}': ${wline}`);
                    } catch (err) {
                        (noKnowledge(err) ? log : warn)(`[kb-prime] kb_import skipped for '${member}' (non-fatal): ${err.message}`);
                    }

                    const primeResult = parseResult(await memberCall(target, 'kb_session_prime', {}));
                    // Same injection rule as relevantKnowledge, applied BEFORE the
                    // cap so a prime dominated by INFERRED captures does not
                    // crowd out the CONFIRMED entries behind them.
                    const entries = (primeResult && Array.isArray(primeResult.top_entries))
                        ? primeResult.top_entries.filter((e) => typeof e?.id === 'string' && isInjectableKbEntry(e))
                        : [];
                    const capped = entries.slice(0, KB_MAX_KNOWLEDGE_ENTRIES);
                    primedByTarget.set(target.id, capped);
                    if (capped.length > 0) knowledge.set(member, capped);
                    primed++;
                } catch (err) {
                    (noKnowledge(err) ? log : warn)(`[kb-prime] failed for member '${member}' (non-fatal): ${err.message}`);
                    skipped++;
                }
            }
            if (primed > 0) log(`[kb-prime] primed ${primed} member repo(s)`);
            return { primed, skipped };
        },
    };
}

/**
 * apra-fleet-0ef / apra-fleet-nx7: the "KNOWLEDGE BANK -- promotion candidates"
 * block, shared verbatim by the per-round reviewer prompt and the Final Review
 * prompt.
 *
 * It lives in one function because the two prompts must state the SAME evidence
 * bar. Duplicating the text invites them to drift, and a drifted bar is
 * invisible: both sides would still "work", just to different standards, and the
 * only symptom would be inconsistent CONFIRMED quality months later.
 *
 * Returns a single-element array (or an empty one) so callers can spread it into
 * their prompt-section list.
 *
 * @param {object[]|undefined} kbCandidates
 * @returns {string[]}
 */
/**
 * KB audit 2026-08-11: the "KNOWLEDGE BANK -- what this repo already knows"
 * block, shared by the doer and reviewer dispatch prompts.
 *
 * WHY THIS EXISTS AT ALL. Every role contract's Step 0 tells the role to call
 * kb_session_prime itself, but priming imports the bible and reads only on each
 * repository's kb_maintainer: a dispatched member's own KB is not primed, so a
 * non-maintainer member (notably a remote one on another host) would get no
 * knowledge. The engine therefore performs the read on the maintainer and
 * hands the result over as prompt content for EVERY dispatched member. Step 0
 * stays correct for the OTHER execution path (an apra-pm orchestrator session
 * running these contracts as local subagents), so both paths get knowledge.
 *
 * Only CONFIRMED, undisputed entries are rendered (isInjectableKbEntry) --
 * every caller's source is already filtered, and this is the last chokepoint
 * before the prompt. CONFIRMED means a reviewer verified the claim when it was
 * captured, not that it is currently true of this branch's tree, which is why
 * the header still tells the role the code wins.
 *
 * Returns a single-element array (or an empty one) so callers can spread it
 * into their prompt-section list, matching kbPromotionBlock.
 *
 * @param {object[]|undefined} entries
 * @returns {string[]}
 */
/**
 * Roles whose prompt BUILDER places the knowledge block itself, at a position
 * that carries meaning. Everything else receives it from the agent() wrapper.
 * Listing them here (rather than inside the wrapper) keeps the two halves of
 * that split visible from the block's own definition -- a role added to one
 * side and forgotten on the other either gets the block twice or never.
 */
export const KB_SELF_INJECTING_ROLES = Object.freeze(new Set([ROLE_DOER, ROLE_REVIEWER]));

/**
 * The only roles that receive the KNOWLEDGE BANK block: planner,
 * plan-reviewer, doer and reviewer (per-round reviews and the final review).
 * Every other dispatch -- deployer, the test runners, harvester, and any role
 * added later -- gets no block and triggers no KB read for one. An allowlist,
 * so a new role is excluded by default.
 */
export const KB_BLOCK_ROLES = Object.freeze(new Set([
    kbRoleConst('planner'), kbRoleConst('plan-reviewer'), ROLE_DOER, ROLE_REVIEWER,
]));

/**
 * FTS terms for a dispatch's kb_query, drawn from what the engine already
 * holds: the beads being worked and their ids.
 *
 * Bead TITLES are the useful half -- they are prose about the change ("stop
 * collapsing unknown_zone into unbound_roi"), which is what matches an entry's
 * title/summary/content. Ids are included because a bead id occasionally
 * appears verbatim in a captured entry, and query() OR-joins its terms, so a
 * term that matches nothing costs a little ranking noise rather than filtering
 * the result to empty. Non-string and blank values are dropped so a partially
 * populated bead cannot produce a malformed query.
 *
 * @param {Array<{id?: string, title?: string}>} beads
 * @param {string[]} beadIds
 * @returns {string[]}
 */
export function kbQueryTerms(beads, beadIds) {
    // Bead TITLES only: tracker ids and stopwords are stripped (they match
    // nothing useful and only add ranking noise), so a bead id in `beadIds`
    // never reaches the query -- it is passed solely so a stray id inside a
    // title is recognised and dropped too.
    const titles = [];
    for (const b of Array.isArray(beads) ? beads : []) {
        if (b && typeof b.title === 'string' && b.title.trim()) titles.push(b.title.trim());
    }
    const knownIds = (Array.isArray(beadIds) ? beadIds : []).filter((id) => typeof id === 'string' && id.trim());
    return cleanQueryTerms(titles, { knownIds });
}

// `captureChannel` (default true, the doer/reviewer/final-review prompt
// builders' case) says whether the recipient's returned `kb_captures` field is
// actually applied by the engine (a 'kb-apply' postResult step -- see
// role-policies.mjs agentTypeAppliesKbCaptures). When it is not, the block
// must not promise that the orchestrator records a capture: those roles'
// prompts tell them to note the finding in their own report instead.
//
// `excludeIds` (optional) drops entries by id from the RAW list, before the
// CONFIRMED filter and the cap, so a removed entry frees its slot. Ids are
// matched on the entries, never on rendered text (a row only carries its id
// when its summary was cut). Used by final review to omit entries it already
// offers for demotion.
export function kbKnowledgeBlock(entries, { captureChannel = true, source = 'prime', reportEmpty = false, excludeIds } = {}) {
    if (!Array.isArray(entries)) return [];
    const excluded = excludeIds instanceof Set ? excludeIds : new Set(Array.isArray(excludeIds) ? excludeIds : []);
    const candidates = excluded.size > 0 ? entries.filter((e) => !(e && excluded.has(e.id))) : entries;
    // CONFIRMED-first, capped at KB_MAX_KNOWLEDGE_ENTRIES. The sources
    // (relevantKnowledge, primeAll) hand entries over in relevance order, so a
    // stable CONFIRMED filter + slice keeps the most relevant ones.
    const injectable = candidates.filter(isInjectableKbEntry).slice(0, KB_MAX_KNOWLEDGE_ENTRIES);
    // The label names where the entries really came from: a per-dispatch
    // kb_query or the hint-driven kb_session_prime.
    const label = source === 'query' ? 'kb_query --top_entries' : 'kb_session_prime --top_entries';
    const captureLine = captureChannel
        ? 'If you discover something non-obvious and durable while working, report it in the '
            + '`kb_captures` field of your structured output and the orchestrator will record it.\n'
        : 'If you discover something non-obvious and durable while working, note it in your '
            + 'own report.\n';
    if (injectable.length === 0) {
        if (!reportEmpty) return [];
        // Nothing relevant matched: say so explicitly rather than falling back
        // to an arbitrary set of entries.
        return [
            'KNOWLEDGE BANK -- what this repo already knows. No relevant CONFIRMED knowledge-bank '
            + 'entries were found for this task (source: ' + (source === 'query' ? 'kb_query' : 'kb_session_prime') + '). '
            + 'Nothing relevant was found, so no entries are provided; proceed from the code itself.\n'
            + captureLine,
        ];
    }
    return [
        'KNOWLEDGE BANK -- what this repo already knows. These entries were captured during '
        + 'earlier work on this repository and are provided so you do not rediscover them the '
        + 'hard way. Read them BEFORE you start.\n'
        + 'Only CONFIRMED entries are included: a reviewer promoted each claim on evidence when '
        + 'it was captured. An entry describes the tree it was captured against, so if one '
        + 'contradicts what you actually observe in the code right now, the code wins -- say so '
        + 'in your notes rather than bending your work to fit the entry.\n'
        + 'You do not need a kb_* tool to read these entries; they do not replace any kb_* lookup '
        + 'your role instructions call for. '
        + 'A summary ending in "..." was cut short and carries its id; if you have kb_query, '
        + 'query it with the entry title and an explicit `limit` (such as 5) to read the full entry: '
        + 'without a `limit` you may get summaries only. "+N more" counts unlisted source files.\n'
        + captureLine
        // Compact on purpose: no indentation, no confidence (always CONFIRMED
        // here), capped summary, trimmed file list, and an id only on a row
        // whose summary was cut. Selection and order above are untouched.
        + wrapUntrustedBlock(label, JSON.stringify(
            injectable.map((e) => {
                const summary = capKbBlockSummary(e.summary);
                return {
                    ...(summary !== e.summary ? { id: e.id } : {}),
                    title: e.title,
                    summary,
                    source_files: trimKbBlockSourceFiles(e.source_files),
                };
            })
        )),
    ];
}

/**
 * How a judging role reads an entry and what else is recorded on its topic,
 * shared by every candidate block. Two calls, not one: a member read naming
 * CONFIRMED together with other tiers lists the CONFIRMED rows first, so a short
 * limit could leave out the very capture being judged.
 */
const KB_LOOKUP_TEXT = 'look it up, with anything else recorded on its topic, in two `kb_query` calls: its title as '
    + '`query` and `limit: 5`, once with `confidence: ["INFERRED", "UNVERIFIED"]` and once with '
    + '`confidence: ["CONFIRMED"]` (one call naming every tier lists CONFIRMED entries first and can leave the others out).';

/**
 * How a reviewer may use the KB while judging offered candidates: READING one
 * of them in full is allowed, RECORDING a decision is not (the orchestrator
 * executes the returned judgements). Shared by the promotion, re-verification
 * and demotion blocks so the three cannot drift apart, and worded to agree with
 * reviewer.md Step 0, which expects a kb_query in every review.
 *
 * `limit` is explicit because a member read that omits it answers with summary
 * rows and no content. The read can come back empty (a member session sees only
 * its own INFERRED captures, and a session may have no KB tools), so the text
 * says what to do then. It covers every tier (KB_LOOKUP_TEXT), so an entry on the same topic that
 * disagrees with the candidate comes back beside it; the reviewer settles that
 * against the code, and reports a wrong unlisted entry through kb_wrong, which
 * the final review offers for demotion. UNVERIFIED is included because a capture
 * that contradicts a stored entry is saved at that tier.
 *
 * @returns {string}
 */
function kbReadCandidateNote() {
    return `Each row below is a summary. Before you judge an entry you may ${KB_LOOKUP_TEXT} If the tool `
        + 'is not available or does not return the entry, judge from the row and the cited files. '
        + 'If another entry it returns disagrees with the one you are judging, check the code to see which is '
        + 'wrong. A wrong listed entry is judged as described below; report a wrong entry that is not listed in '
        + '`kb_wrong`. Judge only the ids listed below, never another entry a query returns.\n';
}

/**
 * KNOWLEDGE BANK -- demotion candidates, rendered into the FINAL verdict
 * prompt only (a round review is offered none). Same bounded shape as
 * kbPromotionBlock (list the offered ids with enough context to judge, say
 * nothing when the list is empty).
 *
 * The rule: an offered CONFIRMED entry is demoted if and only if its claim is
 * false at the sprint branch HEAD -- including when this sprint made it false
 * (a drifted basis is a demote case now: the branch is what merges). A
 * demotion is recorded on this branch and takes effect only if it merges.
 * Every offered id belongs in exactly one of kb_demotions and kb_holds; an id
 * in both or neither gets no verdict (recorded, never a stall).
 *
 * @param {object[]|undefined} kbCandidates
 * @returns {string[]}
 */
export function kbDemotionBlock(kbCandidates) {
    if (!Array.isArray(kbCandidates) || kbCandidates.length === 0) return [];
    return [
        'KNOWLEDGE BANK -- demotion candidates. These entries are currently CONFIRMED and each '
        + 'cites a file this sprint changed or was reported wrong by a role. Judge every one of them against the code at the '
        + 'sprint branch HEAD. Do NOT call a kb_* tool to demote or hold an entry: return your '
        + 'decisions in your structured output and the orchestrator records them.\n'
        + kbReadCandidateNote()
        + 'Demote an entry if and only if its claim is false at the sprint branch HEAD -- '
        + 'including when this sprint\'s own changes made it false. Otherwise hold it: its claim '
        + 'still holds at HEAD. A demotion is recorded on this branch and takes effect only if '
        + 'the branch merges.\n'
        + 'Every id listed below must appear in exactly one of `kb_demotions` and `kb_holds`. '
        + 'An id in both, or in neither, gets no verdict and is left as it is.\n'
        + '`kb_demotions` is [{id, reason, evidence_files}]: the `reason` states what you checked '
        + 'at HEAD that contradicts the claim (at least 20 characters, e.g. "the handler at '
        + 'src/queue.js:40 now retries twice; the claim says it never retries"), and '
        + '`evidence_files` names the repo-relative files you checked -- at least one; a demotion '
        + 'without one is refused. `kb_holds` is a list of ids. Discarding an unconfirmed '
        + '(INFERRED) capture you showed to be wrong is `kb_discards`, never a demotion. Never '
        + 'list the same id in more than one of `kb_promotions`, `kb_discards` and '
        + '`kb_demotions`; the orchestrator refuses it in every list it appears in.\n'
        + (kbCandidates.some((e) => e && Array.isArray(e.reported_wrong))
            ? 'An entry marked `reported_wrong_by_a_role` was reported wrong or stale by a role that '
              + 'worked this sprint (the reasons are given, and may cite no file this sprint changed): '
              + 'treat the report as a lead, not a verdict, and judge the claim against the code at HEAD '
              + 'like every other entry.\n'
            : '')
        + (kbCandidates.some((e) => e && e.withdrawn_on_branch === true)
            ? 'An entry marked `withdrawn_on_this_branch` was withdrawn by an earlier final review on '
              + 'this branch: holding it restores it, demoting it keeps the withdrawal.\n'
            : '')
        + wrapUntrustedBlock('kb_query --confidence CONFIRMED --files <files changed on the sprint branch>', JSON.stringify(
            kbCandidates.map((e) => ({
                id: e.id,
                title: e.title,
                summary: e.summary,
                source_files: e.source_files,
                ...(e && e.withdrawn_on_branch === true ? { withdrawn_on_this_branch: true } : {}),
                ...(e && Array.isArray(e.reported_wrong) ? { reported_wrong_by_a_role: e.reported_wrong } : {}),
            })),
            null,
            2
        )),
    ];
}

/**
 * KB REVIEW -- the entries the harvester may correct this sprint
 * (createKbWorkClient harvestCandidates), rendered into the harvest prompt.
 * Deliberately not titled KNOWLEDGE BANK: that heading names the knowledge
 * block, which the harvester does not get. Empty when nothing is offered.
 *
 * @param {{ promotions?: object[], demotions?: object[] }|undefined} review
 * @returns {string[]}
 */
export function kbHarvestReviewBlock(review) {
    const all = review && Array.isArray(review.promotions) ? review.promotions : [];
    const demotions = review && Array.isArray(review.demotions) ? review.demotions : [];
    const promotions = all.filter((e) => !(e && e.reverify === true));
    const reverify = all.filter((e) => e && e.reverify === true);
    if (all.length === 0 && demotions.length === 0) return [];
    const row = (e) => ({ id: e.id, title: e.title, summary: e.summary, source_files: e.source_files });
    const out = [];
    if (promotions.length > 0 || demotions.length > 0) {
        out.push(
            'KB REVIEW -- knowledge entries to correct. Correct these the way you correct the docs: compare '
            + 'each claim with the code on the sprint branch as it is now. You only propose: do NOT call a kb_* '
            + 'tool to promote, discard or demote an entry; return your decisions in your structured output and '
            + 'the orchestrator records them. Judge only the ids listed here, and only on what you checked in '
            + 'the code. Judge what you can verify and leave out the rest: an entry you do not list stays as it is.\n'
            + `Each row is a summary. You may ${KB_LOOKUP_TEXT} If the tool is not available `
            + 'or does not return the entry, judge from the row and the cited files. If another entry it returns '
            + 'disagrees with a listed one, check the code to see which is wrong: judge the listed one, and name '
            + 'a wrong entry that is not listed in `notes`.\n'
            + 'Every `reason` states what you checked (at least 20 characters).\n'
            + (promotions.length > 0
                ? '- `unconfirmed` entries: list one in `kb_promotions` as {id, reason} when you verified its claim '
                  + 'in the code, or in `kb_discards` as {id, reason} when the code shows it is wrong. Plausible is '
                  + 'not verified: a wrong CONFIRMED entry is worse than no entry.\n'
                : '')
            + (demotions.length > 0
                ? '- `confirmed` entries: list one in `kb_demotions` as {id, reason, evidence_files} only when its '
                  + 'claim is false on the sprint branch now; `evidence_files` names the repo-relative files you '
                  + 'checked, at least one. The demotion takes effect only if the branch merges.\n'
                : '')
            + (demotions.some((e) => e && Array.isArray(e.reported_wrong))
                ? '- An entry marked `reported_wrong_by_a_role` was reported wrong this sprint, with the reasons '
                  + 'given: check it first, as a lead and not a verdict.\n'
                : '')
            + 'Never list the same id in more than one field.\n'
            + wrapUntrustedBlock('kb_list and kb_query rows for the harvest review', JSON.stringify({
                ...(promotions.length > 0 ? { unconfirmed: promotions.map(row) } : {}),
                ...(demotions.length > 0
                    ? { confirmed: demotions.map((e) => ({ ...row(e), ...(Array.isArray(e.reported_wrong) ? { reported_wrong_by_a_role: e.reported_wrong } : {}) })) }
                    : {}),
            }, null, 2)),
        );
    }
    return [...out, ...kbReverifyBlock(reverify)];
}

export function kbPromotionBlock(kbCandidates) {
    if (!Array.isArray(kbCandidates) || kbCandidates.length === 0) return [];
    const reverify = kbCandidates.filter((e) => e && e.reverify === true);
    const inferred = kbCandidates.filter((e) => !(e && e.reverify === true));
    return [...kbInferredPromotionBlock(inferred), ...kbReverifyBlock(reverify)];
}

/**
 * KNOWLEDGE BANK -- re-verification candidates: CONFIRMED entries the bible
 * commit refused to publish because a file they cite changed after they were
 * confirmed (kb_bible_commit basis_mismatch). Rendered by kbPromotionBlock
 * next to the promotion candidates, in both reviewer prompts. A CONFIRM
 * re-stamps the entry's basis at HEAD and publishes it; a refusal drops it
 * from the bible without deleting or demoting it.
 *
 * @param {object[]} rows rows marked reverify: true, each naming changed_files [{path, reason}]
 * @returns {string[]}
 */
export function kbReverifyBlock(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return [];
    return [
        'KNOWLEDGE BANK -- re-verification candidates. These entries are already CONFIRMED, but '
        + 'a file each one cites changed after it was confirmed, so its recorded basis no longer '
        + 'matches and it cannot be published to the knowledge bible as it is. `changed_files` '
        + 'names each such file and why it no longer matches (changed, absent, or no recorded '
        + 'basis). Check every claim against those files at the sprint branch HEAD. Do NOT call '
        + 'a kb_* tool to promote or discard an entry: return your decisions in your structured output.\n'
        + kbReadCandidateNote()
        + 'If the claim still holds at HEAD, list it in `kb_promotions` as {id, reason}, the '
        + 'reason stating what you checked (at least 20 characters): its basis is re-recorded at '
        + 'HEAD and it is published. If it no longer holds, list it in `kb_discards` as {id, '
        + 'reason}, the reason stating what contradicts it: for these entries a discard only '
        + 'keeps the entry out of the bible -- it is not deleted or demoted. An id you list in '
        + 'neither is offered again at a later review, and dropped from the bible (with a '
        + 'warning) if nobody re-verifies it. Never list the same id in both fields.\n'
        + wrapUntrustedBlock('kb_bible_commit basis_mismatch skips', JSON.stringify(
            rows.map((e) => ({
                id: e.id,
                ...(typeof e.title === 'string' ? { title: e.title } : {}),
                ...(typeof e.summary === 'string' ? { summary: e.summary } : {}),
                ...(Array.isArray(e.source_files) ? { source_files: e.source_files } : {}),
                changed_files: Array.isArray(e.changed_files) ? e.changed_files : [],
            })),
            null,
            2
        )),
    ];
}

function kbInferredPromotionBlock(kbCandidates) {
    if (!Array.isArray(kbCandidates) || kbCandidates.length === 0) return [];
    return [
        'KNOWLEDGE BANK -- promotion candidates. These entries were captured during this '
        + 'sprint and sit at INFERRED. Promoting them to CONFIRMED, or discarding them, is '
        + 'your decision. Do NOT call a kb_* tool to promote or discard an entry: '
        + 'return your decisions in your structured output and the orchestrator executes them -- '
        + '`kb_promotions` as [{id, reason}] for entries to CONFIRM, `kb_discards` as '
        + '[{id, reason}] for entries to DISCARD.\n'
        + kbReadCandidateNote()
        + 'Promote ONLY entries whose claim you independently verified during THIS review '
        + '-- by reading the diff, running the tests, or checking the cited files yourself. '
        + 'The `reason` must state that evidence (at least 20 characters, e.g. "verified '
        + 'against server/transit.js:88 and the reopen test"). Evidence, not plausibility: '
        + 'if an entry merely looks correct, leave it INFERRED -- that is a perfectly good '
        + 'resting state, and a wrong CONFIRMED entry is worse than no entry. Never '
        + 'blanket-promote, and never promote by module, tag or timestamp. Promoting '
        + 'nothing is a valid outcome; return [] in that case.\n'
        + 'Discard ONLY entries you showed to be WRONG during this review, with the same '
        + 'evidence bar: the `reason` states what you checked that contradicts the claim. '
        + 'A discarded entry drops out of every later read. An entry you cannot confirm '
        + 'is not thereby wrong -- leave it INFERRED. Never list the same id in both '
        + 'fields; the orchestrator refuses both.\n'
        + wrapUntrustedBlock('kb_query --tag member:<maintainer> --confidence INFERRED', JSON.stringify(
            kbCandidates.map((e) => ({
                id: e.id,
                title: e.title,
                summary: e.summary,
                source_files: e.source_files,
            })),
            null,
            2
        )),
    ];
}
