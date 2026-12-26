// Turns a result into what is posted. Everything the model wrote is untrusted text.
import { hasSecretShape } from '../../fleet-sprint/kb.mjs';
import { SEVERITIES } from '../stages.mjs';

// What the shared check leaves out because it judges only knowledge entries: a public review is stricter.
// tests/secret-shapes.test.ts keeps it in step with src/utils/redact-known-secrets.ts.
const MORE_SECRETS = [/\bASIA[0-9A-Z]{16}\b/, /\bATATT[A-Za-z0-9_=-]{20,}/, /\bglpat-[A-Za-z0-9_-]{16,}/, /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/, /\bsk-(?=[\w-]*\d)[A-Za-z0-9_-]{20,}/, /\bhf_[A-Za-z0-9]{30,}/, /\bAIza[0-9A-Za-z_-]{35}/, /(?:password|passwd|secret|token|api[_-]?key)["']?\s*[:=]\s*["']?(?=[\w+/!@#$%^&*=-]*\d)(?=[\w+/!@#$%^&*=-]*[A-Za-z])[\w+/!@#$%^&*=-]{12,}/i, /:\/\/[^\s/:@]{1,200}:[^\s/@]{1,200}@/]; // with a digit: a long name in code is no secret
export const findSecret = (text) => hasSecretShape(text) || MORE_SECRETS.some((s) => s.test(text));

// Only the key itself: a header that is merely quoted must not take the text after it along.
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:(?:\s|\\n|>)+(?:[\w+/=]{16,}|(?:Proc-Type|DEK-Info):[^\n]*))*(?:(?:\s|\\n|>)*[\w+/=]{0,15}(?:\s|\\n|>)*-----END [A-Z0-9 ]*PRIVATE KEY-----)?/g;

/** Takes out what looks like a secret and keeps the rest, which says what is wrong and where. */
export function hideSecrets(text) {
    const GONE = '(looks like a secret, removed)';
    let t = text.replace(PRIVATE_KEY, GONE).replace(/\S+/g, (word) => (findSecret(word) ? GONE : word));
    for (const s of MORE_SECRETS) t = t.replace(new RegExp(s, `${s.flags}g`), GONE);
    // Some secrets have spaces in them, such as a private key. Then the line goes, but not the place it names.
    return t.split('\n').map((l) => (findSecret(l) ? `${/^\d+\. `[^`]+`/.exec(l)?.[0] ?? ''} ${GONE}`.trim() : l)).join('\n');
}

/** For a private notice: addresses stay readable, because they say where data would go, but nothing in it is a link, a mention or HTML. */
export const asPlainText = (text) => `~~~~\n${text.replace(/~{3,}/g, '~~')}\n~~~~`;

// Details of the machine the reviewer runs on have no place in a public review.
const PRIVATE_PLACES = /\/home\/[\w.-]+|\b(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3}){2,3}\b/;

/** Makes model text safe to post: no mentions, pictures, HTML or outside links, and no local paths. */
export function clean(text, reviewFolder = null) {
    let t = String(text ?? '');
    if (reviewFolder) t = t.replaceAll(new RegExp(`${reviewFolder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[\\w.-]+/(?:code|merged|docs-of-target-branch)/`, 'g'), '');
    // A link keeps its target only when that is plainly a path in the repository.
    return t.replace(/!+\[/g, '[').replace(/\]\(([^)]*)\)/g, (all, to) => (/[:\\&]|\/\//.test(to) ? ']' : all))
        .replace(/https?:\/\/(?!github\.com\/)\S+/gi, '(link removed)').replace(/\bwww\.\S+/gi, '(link removed)').replace(/^(\s*\[[^\]]+\]:\s*)(?:\\?\/){2}\S*/gm, '$1(link removed)')
        .replace(/<(?=[a-zA-Z!/])/g, '&lt;').replace(/(^|[^\w`/])@(?=[A-Za-z0-9])/g, '$1@\u200b')
        .replace(new RegExp(PRIVATE_PLACES, 'g'), '(local path)');
}

/** What the reviewer is told about CI. */
export const CI = { notStarted: 'has not started', running: 'is still running', passed: 'passed', failed: 'failed' };
const CI_ADVICE = { run: 'I found nothing that speaks against running CI.', look_first: 'Please look at the change yourself before you let CI run.' };
const TITLE = '**Review of commit';
/** Whether this is a review written by this service, also from before the title was changed. */
export const isOwnReview = (text) => text.startsWith(TITLE) || text.startsWith('**Second review of commit');

const numbered = (items) => items.map((x, i) => `${i + 1}. ${x}`).join('\n');
const LABEL = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low', nit: 'Nit' };
const MUST_BE_COMMENT = new Set(['critical', 'high']);
/** Whether something should be fixed before merging. */
export const isSerious = (findings) => findings.some((f) => MUST_BE_COMMENT.has(f.severity));
/** For example: 2 critical, 1 low */
export const countLevels = (findings) => SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s).length]).filter(([, n]) => n).map(([s, n]) => `${n} ${s}`).join(', ');
/** Earlier findings that are not known to be fixed, also when the answer does not mention them. */
export function stillOpen(request, review) {
    const fixed = new Set((review.earlierFindings ?? []).filter((e) => e.status === 'fixed').map((e) => e.id));
    return (request.earlierFindings ?? []).filter((f) => !fixed.has(f.id));
}
const FILL_UP_TO = 10; // comments; more only when that many are critical or high

/**
 * Every critical and high finding becomes a comment on the code, then the others in order until there are 10.
 * GitHub takes comments only on lines of the diff. An important finding elsewhere in a changed file goes to
 * the nearest such line. @returns {{ comments: { finding: object, line: number }[], rest: object[] }}
 */
function placeFindings(findings, lines = {}) {
    const comments = [];
    const rest = [];
    for (const f of findings) { // sorted, most serious first
        const must = MUST_BE_COMMENT.has(f.severity);
        const open = f.onlyInTarget ? [] : lines[f.file] ?? []; // that line number is not one of the pull request
        const line = open.includes(f.line) ? f.line : must && open.length ? open.reduce((a, b) => (Math.abs(b - f.line) < Math.abs(a - f.line) ? b : a)) : null;
        if (line && (must || comments.length < FILL_UP_TO)) comments.push({ finding: f, line });
        else rest.push(f);
    }
    return { comments, rest };
}

const count = (n, thing) => `${n} ${thing}${n === 1 ? '' : 's'}`;

function mergeText(m, c) {
    const facts = `The branch is ${count(m.behind, 'commit')} behind. ${m.conflicts.length ? `Git finds conflicts in ${count(m.conflicts.length, 'file')}.` : 'Git finds no conflicts.'}`;
    const how = new Map((m.resolutions ?? []).map((r) => [r.file, r.resolution]));
    const list = m.conflicts.slice(0, 15).map((f) => `\`${c(f)}\`${how.has(f) ? `: ${c(how.get(f))}` : ''}`);
    if (m.conflicts.length > 15) list.push(`and ${m.conflicts.length - 15} more`);
    return `**When merged:** ${facts}${m.summary ? ` ${c(m.summary)}` : ''}${list.length ? `\n\n${numbered(list)}` : ''}`;
}

/**
 * @returns {{ body: string, comments: { path: string, line: number, side: 'RIGHT', body: string }[] }}
 * Throws when something that looks like a secret would be posted.
 */
export function buildReview({ result, request, config }) {
    const c = (t) => clean(t, config.reviewsDir);
    const r = result.review;
    const textOf = (f) => `**${LABEL[f.severity]}: ${c(f.title)}**\n\n${c(f.problem)}\n\n**Suggestion:** ${c(f.suggestion)}${f.confidence === 'low' ? '\n\n*Not certain: please check.*' : ''}${f.causedByPr === false ? '\n\n*This was there before this pull request.*' : ''}${f.alsoAt?.length ? `\n\nAlso at: ${f.alsoAt.map((a) => `\`${c(a.file)}:${a.line}\``).join(', ')}` : ''}`;
    const { findings } = r;
    const open = stillOpen(request, r);
    const { comments: placed, rest } = placeFindings(findings, result.lines);
    // An important finding in a file that the pull request does not change cannot be a comment, so its text goes here.
    const listed = rest.map((f) => `- **${LABEL[f.severity]}:** ${c(f.title)} (\`${c(f.file)}:${f.line}\`)${MUST_BE_COMMENT.has(f.severity) ? `\n\n  ${c(f.problem)}\n\n  **Suggestion:** ${c(f.suggestion)}`.replace(/\n(?=[^\n ])/g, '\n  ') : ''}`);
    const parts = [`${TITLE} ${request.head.slice(0, 9)}**`];
    if (r.thanks && !request.authorIsBot) parts.push(c(r.thanks));
    parts.push(`**What changes:** ${c(r.changesForUsers)}`);
    if (r.goodPoints.length) parts.push(`**What is good**\n\n${numbered(r.goodPoints.map(c))}`);
    if (result.findingsCheck === 'failed') parts.push('**Findings:** there were possible problems, but they could not be confirmed, so none are shown.');
    else if (!findings.length) parts.push(`**Findings:** no ${open.length ? 'new ' : ''}problems found.`);
    else parts.push(`**Findings:** ${findings.length} (${countLevels(findings)}).${placed.length ? ` ${count(placed.length, 'comment')} on the code.` : ''}${rest.length ? `\n\n${placed.length ? 'Not commented on the code:\n\n' : ''}${listed.join('\n')}` : ''}`);
    const earlier = request.earlierFindings ?? [];
    if (earlier.length) {
        parts.push(`**From the last review:** ${earlier.length - open.length} fixed, ${open.length} still open${countLevels(open) ? ` (${countLevels(open)})` : ''}\n\n${numbered(earlier.map((f) => `${open.includes(f) ? '**Still open**' : 'Fixed'}: ${c(f.title)} (\`${c(f.file)}\`)`))}`);
    }
    parts.push(`**Risk: ${r.risk.level}.** ${c(r.risk.reason)}\n\n**Reward: ${r.reward.level}.** ${c(r.reward.reason)}`);
    if (result.merge) parts.push(mergeText(result.merge, c));
    parts.push(`**The bigger picture**\n\n${numbered([].concat(r.biggerPicture.opinion, r.biggerPicture.betterWay ? `**A better way:** ${r.biggerPicture.betterWay}` : []).map(c))}`);
    parts.push(`**Tests: ${r.tests.level}.** ${c(r.tests.summary)}${r.tests.gaps.length ? `\n\n${numbered(r.tests.gaps.map((g) => `${c(g.behaviour)} *Test:* ${c(g.suggestedTest)}`))}` : ''}`);
    if (request.prSource === 'internal' && request.ciStatus === CI.notStarted) {
        parts.push(`**CI has not started**${result.merge?.conflicts.length ? ', because git finds conflicts with the target branch. It starts when they are solved' : ''}. No test has run on this commit.`);
    }
    if (request.prSource === 'external' && request.ciStatus === CI.notStarted) {
        const { advice, whatRuns, watchFor = [] } = r.beforeCi ?? {};
        const places = watchFor.map((w) => `\`${c(w.file)}:${w.line}\` ${c(w.whatItDoes)}`);
        parts.push(`**Before CI runs:** ${CI_ADVICE[advice] ?? CI_ADVICE.look_first}${whatRuns ? ` ${c(whatRuns)}` : ''}${places.length ? `\n\n${numbered(places)}` : ''}`);
    }
    const details = [];
    if (r.limits.length) details.push(`**Not checked**\n\n${numbered(r.limits.map(c))}`);
    if (r.proposedMemories?.length) details.push(`**Suggested for the knowledge bank**\n\n${numbered(r.proposedMemories.map((m) => `**${c(m.title)}:** ${c(m.summary)} ${c(m.content)} (${m.sourceFiles.map((s) => `\`${c(s)}\``).join(', ')})${m.corrects ? ` Corrects entry \`${c(m.corrects)}\`.` : ''}`))}`);
    if (details.length) parts.push(`<details><summary>Limits and suggestions</summary>\n\n${details.join('\n\n')}\n\n</details>`);
    // One quoted string, for example from a test, must not cost the whole review.
    const body = hideSecrets(parts.join('\n\n'));
    const comments = placed.map(({ finding: f, line }) => ({ path: f.file, line, side: 'RIGHT', body: hideSecrets(`${textOf(f)}${line === f.line ? '' : `\n\nThis is about line ${f.line}, which is not part of the diff.`}`) }));
    if ([body, ...comments.map((x) => x.body)].some(findSecret)) throw new Error('the review contains something that looks like a secret; it was not posted');
    return { body, comments };
}
