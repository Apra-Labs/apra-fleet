// Turns a result into what is posted. Everything the model wrote is untrusted text.
import { hasSecretShape } from '../../fleet-sprint/kb.mjs';

// What the shared check leaves out because it judges only knowledge entries: a public review is stricter.
const MORE_SECRETS = [/\bsk-[A-Za-z0-9_-]{20,}/, /\bhf_[A-Za-z0-9]{30,}/, /\bAIza[0-9A-Za-z_-]{35}/, /\b(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9+/_-]{24,}/i];
export const findSecret = (text) => hasSecretShape(text) || MORE_SECRETS.some((s) => s.test(text));

/** For a private notice: takes out what looks like a secret and keeps the rest, which says what is wrong and where. */
export function hideSecrets(text) {
    const GONE = '(looks like a secret, removed)';
    let t = text.replace(/\S+/g, (word) => (findSecret(word) ? GONE : word));
    for (const s of MORE_SECRETS) t = t.replace(new RegExp(s, `${s.flags}g`), GONE);
    // Some secrets have spaces in them, such as a private key. Then the line goes, but not the place it names.
    return t.split('\n').map((l) => (findSecret(l) ? `${/^\d+\. `[^`]+`/.exec(l)?.[0] ?? ''} ${GONE}`.trim() : l)).join('\n');
}

// Details of the machine the reviewer runs on have no place in a public review.
const PRIVATE_PLACES = /\/home\/[\w.-]+|\b(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3}){2,3}\b/;

/** Makes model text safe to post: no mentions, pictures, HTML or outside links, and no local paths. */
export function clean(text, reviewFolder = null) {
    let t = String(text ?? '');
    if (reviewFolder) t = t.replaceAll(new RegExp(`${reviewFolder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[\\w.-]+/(?:code|merged|docs-of-target-branch)/`, 'g'), '');
    return t.replace(/!\[/g, '[').replace(/\]\(\s*https?:[^)]*\)/g, ']').replace(/https?:\/\/(?!github\.com\/)\S+/g, '(link removed)')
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
const SEVERITY = { P1: 'Fix before merging', P2: 'Should be fixed', P3: 'Minor' };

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
    const textOf = (f) => `**${SEVERITY[f.severity]}: ${c(f.title)}**\n\n${c(f.problem)}\n\n**Suggestion:** ${c(f.suggestion)}${f.confidence === 'low' ? '\n\n*Not certain: please check.*' : ''}${f.causedByPr === false ? '\n\n*This was there before this pull request.*' : ''}${f.alsoAt?.length ? `\n\nAlso at: ${f.alsoAt.map((a) => `\`${c(a.file)}:${a.line}\``).join(', ')}` : ''}`;
    const findings = r.findings.slice(0, 10);
    const inline = findings.filter((f) => result.lines?.[f.file]?.includes(f.line));
    const others = findings.filter((f) => !inline.includes(f));
    const parts = [`${TITLE} ${request.head.slice(0, 9)}**`];
    if (r.thanks && !request.authorIsBot) parts.push(c(r.thanks));
    parts.push(`**What changes:** ${c(r.changesForUsers)}`);
    if (r.goodPoints.length) parts.push(`**What is good**\n\n${numbered(r.goodPoints.map(c))}`);
    if (result.findingsCheck === 'failed') parts.push('**Findings:** there were possible problems, but they could not be confirmed, so none are shown.');
    else if (!findings.length) parts.push('**Findings:** no problems found.');
    else parts.push(`**Findings:** ${findings.length}${inline.length ? `, ${others.length ? `${inline.length} of them` : 'all'} as comments on the code` : ''}.${others.length ? `\n\n${others.map((f) => `**\`${c(f.file)}:${f.line}\`** ${textOf(f)}`).join('\n\n')}` : ''}`);
    const before = new Map((r.earlierFindings ?? []).map((e) => [e.id, e.status]));
    const earlier = (request.earlierFindings ?? []).filter((f) => before.has(f.id));
    if (earlier.length) {
        const fixed = earlier.filter((f) => before.get(f.id) === 'fixed').length;
        parts.push(`**From the last review:** ${fixed} fixed, ${earlier.length - fixed} still open\n\n${numbered(earlier.map((f) => `${before.get(f.id) === 'fixed' ? 'Fixed' : '**Still open**'}: ${c(f.title)} (\`${c(f.file)}\`)`))}`);
    }
    parts.push(`**Risk: ${r.risk.level}.** ${c(r.risk.reason)}\n\n**Reward: ${r.reward.level}.** ${c(r.reward.reason)}`);
    if (result.merge) parts.push(mergeText(result.merge, c));
    parts.push(`**The bigger picture**\n\n${numbered([].concat(r.biggerPicture.opinion, r.biggerPicture.betterWay ? `**A better way:** ${r.biggerPicture.betterWay}` : []).map(c))}`);
    parts.push(`**Tests: ${r.tests.level}.** ${c(r.tests.summary)}${r.tests.gaps.length ? `\n\n${numbered(r.tests.gaps.slice(0, 6).map((g) => `${c(g.behaviour)} *Test:* ${c(g.suggestedTest)}`))}` : ''}`);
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
    const body = parts.join('\n\n');
    const comments = inline.map((f) => ({ path: f.file, line: f.line, side: 'RIGHT', body: textOf(f) }));
    if ([body, ...comments.map((x) => x.body)].some(findSecret)) throw new Error('the review contains something that looks like a secret; it was not posted');
    return { body, comments };
}
