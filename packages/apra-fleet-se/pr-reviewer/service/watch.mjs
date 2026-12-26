#!/usr/bin/env node
// Runs as the bot account: the only part that holds the GitHub key. It never runs a model and never
// touches a pull request's code. It decides which pull request is next, shows the state on it as a
// check, hands the request to run.mjs through a folder, and posts the result.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { writeJsonFileAtomic } from '@apralabs/apra-fleet-workflow/viewer/debounced-writer';
import { DEFAULTS, readConfig } from '../config.mjs';
import { GitHub } from './github.mjs';
import { CI, asPlainText, buildReview, clean, countLevels, hideSecrets, isOwnReview, isSerious, stillOpen } from './publish.mjs';

const MINUTE = 60_000;
const MOST_TEXT = 60_000; // GitHub refuses a text of more than 65536 characters
const TRIES = 5; // rounds in a row before a failing call to GitHub is given up on, or told to the maintainers
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Watcher {
    constructor({ config, github, now = Date.now, log = console.log }) {
        Object.assign(this, { config: { ...DEFAULTS, ...config }, github, now, log, pushers: new Map() });
        this.state = fs.existsSync(config.stateFile) ? JSON.parse(fs.readFileSync(config.stateFile, 'utf8')) : { current: null, prs: {}, since: new Date(now()).toISOString() };
    }

    save() { writeJsonFileAtomic(this.config.stateFile, this.state); }

    pr(number) { return (this.state.prs[number] ??= { done: {} }); }

    /** Everything that changes something on GitHub goes through here, so that a dry run changes nothing. */
    async write(method, repo, url, body) { return this.config.mode === 'post' ? this.github.call(method, repo, url, body) : {}; }

    async check(request, fields) {
        const { repo, checkName } = this.config;
        try {
            if (request.checkId) return void await this.write('PATCH', repo, `/check-runs/${request.checkId}`, { ...fields });
            const made = await this.write('POST', repo, '/check-runs', { name: checkName, head_sha: request.head, ...fields });
            request.checkId = made.id;
            this.state.app = made.app?.slug ?? this.state.app;
        } catch (err) { this.log(`could not show the state on #${request.number}: ${err.message}`); }
    }

    /**
     * Somebody who can push can ask for a review with a comment that starts with /review.
     * One call for the whole repository: one for each pull request would use up what GitHub allows.
     */
    async readCommands(pulls) {
        const begun = this.now();
        const comments = await this.github.all(this.config.repo, `/issues/comments?since=${encodeURIComponent(this.state.commandsReadAt ?? this.state.since)}`);
        const open = new Set(pulls.map((p) => p.number));
        for (const c of comments) {
            const number = Number(c.issue_url.split('/').at(-1));
            if (!open.has(number) || !/^\/review\b/.test(c.body ?? '') || c.user?.type === 'Bot' || !await this.canPush(c.user?.login)) continue;
            const mine = this.pr(number);
            if (Date.parse(c.created_at) > Date.parse(mine.askedAt ?? this.state.since)) mine.askedAt = c.created_at;
        }
        this.state.commandsReadAt = new Date(begun - 5 * MINUTE).toISOString(); // the clocks may differ
    }

    askedByComment(mine) { return Date.parse(mine.askedAt) > Date.parse(mine.lastAsked ?? this.state.since); }

    askedByFile(number) { return fs.existsSync(path.join(this.config.askDir, String(number))); }

    /** Asked once for each person in a round. A member of the organization or a collaborator can be without that right. */
    async canPush(login) {
        if (!login) return false;
        if (!this.pushers.has(login)) {
            let may = false;
            try {
                may = ['admin', 'write'].includes((await this.github.call('GET', this.config.repo, `/collaborators/${encodeURIComponent(login)}/permission`)).permission);
            } catch (err) { if (err.status !== 404) throw err; }
            this.pushers.set(login, may);
        }
        return this.pushers.get(login);
    }

    /** From somebody who can push to the repository. A branch in the repository proves that too. */
    async isInternal(pull) { return pull.head.repo?.full_name === this.config.repo || this.canPush(pull.user?.login); }

    /** What CI says about a commit, and the names of the tests that failed, or of the check when it names none. */
    async readCi(head) {
        const { repo, checkName } = this.config;
        const all = await this.github.all(repo, `/commits/${head}/check-runs`);
        // Its own checks are not CI, also those from before checkName was changed.
        const isMine = (r) => r.name === checkName || (this.state.app && r.app?.slug === this.state.app);
        const mine = new Set(all.filter(isMine).map((r) => r.check_suite?.id));
        const runs = all.filter((r) => !isMine(r));
        const suites = (await this.github.all(repo, `/commits/${head}/check-suites`)).filter((s) => !mine.has(s.id));
        // GitHub's own code scan also runs where the tests cannot, such as on a pull request with conflicts.
        const isScan = (r) => r.app?.slug === 'github-advanced-security' || /^Analyze \(/.test(r.name);
        if (!runs.some((r) => !isScan(r) && r.conclusion !== 'skipped') || suites.some((s) => s.conclusion === 'action_required')) return { status: CI.notStarted, failedTests: [] };
        // Between two jobs every run can be completed while the suite is not. A suite without runs belongs to an app that does nothing.
        if (runs.some((r) => r.status !== 'completed') || suites.some((s) => s.latest_check_runs_count && s.status !== 'completed')) return { status: CI.running, failedTests: [] };
        const failed = runs.filter((r) => !['success', 'neutral', 'skipped'].includes(r.conclusion));
        const names = new Set();
        for (const run of failed) {
            const tests = (await this.github.all(repo, `/check-runs/${run.id}/annotations`)).filter((a) => a.annotation_level === 'failure' && a.title).map((a) => a.title.slice(0, 300));
            for (const name of tests.length ? tests : [run.name]) names.add(name);
        }
        return { status: failed.length ? CI.failed : CI.passed, failedTests: [...names].slice(0, 100) };
    }

    /** One pull request that GitHub cannot answer for must not stop the others. */
    async guarded(pull, step) {
        const mine = this.pr(pull.number);
        try {
            return await step();
        } catch (err) {
            mine.errors = (mine.errors ?? 0) + 1;
            this.log(`#${pull.number}: skipped in this round: ${err.message}`);
            if (mine.errors === TRIES) await this.alert('The PR reviewer cannot start a review', `Pull request: ${pull.html_url}\n\nReason: ${err.message}`);
            return null;
        }
    }

    /** Starts the first review that can start. */
    async startNext() {
        this.pushers.clear();
        const pulls = (await this.github.all(this.config.repo, `/pulls?state=open&base=${encodeURIComponent(this.config.branch)}&sort=created&direction=asc`));
        await this.readCommands(pulls);
        const asked = []; const external = []; const internal = [];
        for (const pull of pulls) {
            const mine = this.pr(pull.number);
            if (mine.again || this.askedByFile(pull.number) || this.askedByComment(mine)) asked.unshift({ pull, why: 'asked' });
            else if (!pull.draft && !mine.done[pull.head.sha]) {
                const list = await this.guarded(pull, async () => (await this.isInternal(pull) ? internal : external));
                list?.push({ pull, why: 'new' });
            }
        }
        // A maintainer waits for the review of an external one before CI may run. The others are in no hurry.
        for (const next of [...asked, ...external, ...internal]) {
            await this.guarded(next.pull, async () => {
                const ci = await this.readCi(next.pull.head.sha);
                if (!await this.isInternal(next.pull) || await this.ciIsOver(next, ci)) await this.start({ ...next, ci });
                delete this.pr(next.pull.number).errors;
            });
            if (this.state.current) return;
        }
    }

    /** CI has finished, or it cannot start: GitHub runs no tests when there are conflicts. Where it never starts for another reason, somebody has to ask. */
    async ciIsOver({ pull, why }, ci) {
        if (ci.status !== CI.notStarted) return ci.status !== CI.running;
        return why === 'asked' || (await this.github.call('GET', this.config.repo, `/pulls/${pull.number}`)).mergeable === false;
    }

    async start({ pull, why, ci }) {
        const { repo } = this.config;
        const mine = this.pr(pull.number);
        const head = pull.head.sha;
        const files = await this.github.all(repo, `/pulls/${pull.number}/files`);
        const fingerprint = createHash('sha256').update(files.map((f) => `${f.filename}\0${f.status}\0${f.patch ?? f.sha}`).join('\n')).digest('hex');
        if (why === 'new' && mine.fingerprint === fingerprint) {
            mine.done[head] = 'same change as the last review';
            this.log(`#${pull.number}: only moved to a new base, not reviewed again`);
            return;
        }
        const commits = (await this.github.all(repo, `/pulls/${pull.number}/commits`)).map((c) => c.commit.message.split('\n')[0]);
        const reviews = await this.github.all(repo, `/pulls/${pull.number}/reviews`);
        const me = reviews.find((r) => r.user?.type === 'Bot' && isOwnReview(r.body ?? ''))?.user.login; // its own words go in as earlierFindings
        const discussion = [...reviews, ...await this.github.all(repo, `/pulls/${pull.number}/comments`), ...await this.github.all(repo, `/issues/${pull.number}/comments`)]
            .filter((c) => c.body?.trim() && !/^\/review\b/.test(c.body) && (!me || c.user?.login !== me))
            .map((c) => ({ author: c.user?.login ?? 'unknown', at: c.submitted_at ?? c.created_at, file: c.path, text: c.body.slice(0, 6000) }))
            .sort((a, b) => String(a.at).localeCompare(String(b.at))).slice(-40);
        const request = {
            id: `${pull.number}-${head.slice(0, 12)}-${Math.floor(this.now() / 1000)}`, number: pull.number, head, title: pull.title, body: pull.body ?? '',
            author: pull.user.login, authorIsBot: pull.user.type === 'Bot', prSource: await this.isInternal(pull) ? 'internal' : 'external',
            commits, ciStatus: ci.status, failedTests: ci.failedTests,
            earlierFindings: mine.findings ?? [], discussion, url: pull.html_url, why,
        };
        await this.check(request, { status: 'in_progress', started_at: new Date(this.now()).toISOString(), output: { title: 'Reviewing', summary: 'Started. A large pull request can take hours.' } });
        writeJsonFileAtomic(path.join(this.config.requestsDir, `${request.id}.json`), request);
        mine.lastAsked = new Date(this.now()).toISOString();
        delete mine.again;
        fs.rmSync(path.join(this.config.askDir, String(pull.number)), { force: true });
        this.state.current = { ...request, fingerprint, startedAt: this.now() };
        this.log(`#${pull.number}: review of ${head.slice(0, 9)} started (${why})`);
    }

    async finish() {
        const request = this.state.current;
        const file = path.join(this.config.resultsDir, `${request.id}.json`);
        const late = this.now() - request.startedAt > (this.config.limitMinutes + 25) * MINUTE;
        if (!fs.existsSync(file) && !late) return false;
        const result = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { status: 'failed', reason: 'no result came back in time' };
        const mine = this.pr(request.number);
        // Given up on: the reviewer must not start it any more.
        if (!fs.existsSync(file)) fs.rmSync(path.join(this.config.requestsDir, `${request.id}.json`), { force: true });
        // Private first: a safety concern must reach the maintainers even when the review or posting it fails.
        if (!request.safetyReported) await this.reportSafety(request, result.review?.safety ?? result.safety);
        request.safetyReported = true;
        try {
            if (result.status !== 'done') throw new Error(result.reason);
            if (result.head !== request.head) throw new Error(`the result is for ${result.head}, not for ${request.head}`);
            const url = await this.post(request, result);
            mine.done[request.head] = 'reviewed';
            mine.fingerprint = request.fingerprint;
            // What is still open stays on the list, so that the next review looks at it again.
            const open = stillOpen(request, result.review);
            mine.findings = open.concat(result.review.findings.map((f, i) => ({ id: `${request.head.slice(0, 7)}-${i + 1}`, severity: f.severity, file: f.file, line: f.line, title: f.title, problem: f.problem, suggestion: f.suggestion })));
            const { findings } = result.review;
            const n = findings.length;
            // Neutral is grey: it catches the eye and never blocks a merge.
            const title = [countLevels(findings) || (open.length ? 'nothing new' : 'no problems found'), open.length ? `${open.length} still open from before` : ''].filter(Boolean).join(', ');
            const grey = result.incomplete || isSerious([...findings, ...open]);
            await this.check(request, { status: 'completed', conclusion: grey ? 'neutral' : 'success', output: { title: `${result.incomplete ? 'Not everything was reviewed' : 'Reviewed'}: ${title}`, summary: url ?? 'Not posted (dry run).' } });
            await this.recovered();
            this.log(`#${request.number}: posted, ${n} findings`);
        } catch (err) {
            // The review itself is there: only posting it is tried again, not hours of work.
            if (err.postAgain && (request.postTries = (request.postTries ?? 0) + 1) < TRIES) {
                this.log(`#${request.number}: not posted, trying again in the next round: ${err.message}`);
                return false;
            }
            // Not finished means never done. One more try, then it waits for a new push or for /review.
            const tries = (mine.failures?.[request.head] ?? 0) + 1;
            mine.failures = { [request.head]: tries };
            if (tries >= 2) mine.done[request.head] = 'not reviewed';
            else mine.again = true;
            await this.check(request, { status: 'completed', conclusion: 'neutral', output: { title: 'Not reviewed', summary: tries >= 2 ? 'The review did not finish. Comment /review to ask for a new one.' : 'The review did not finish. It will be tried once more.' } });
            this.log(`#${request.number}: NOT REVIEWED: ${err.message}`);
            await this.alert('The PR reviewer could not finish a review', `Pull request: ${request.url}\n\nReason: ${err.message}\n\nLog: ${request.id}.log on the reviewer's machine`, 'health');
        }
        this.state.current = null;
        return true;
    }

    async post(request, result) {
        const { repo } = this.config;
        const { body, comments } = buildReview({ result, request, config: this.config });
        fs.writeFileSync(path.join(this.config.postedDir, `${request.id}.md`), `${body}\n\n${comments.map((c) => `--- ${c.path}:${c.line}\n${c.body}`).join('\n\n')}\n`);
        if (this.config.mode !== 'post') return null;
        try {
            return await this.send(request, body, comments);
        } catch (err) {
            throw Object.assign(err, { postAgain: !err.final && !(err.status >= 400 && err.status < 500 && ![403, 408, 429].includes(err.status)) });
        }
    }

    async send(request, body, comments) {
        const { repo } = this.config;
        const now = await this.github.call('GET', repo, `/pulls/${request.number}`);
        if (now.state !== 'open') throw Object.assign(new Error('the pull request was closed while it was being reviewed'), { final: true });
        if (request.postTries) { // GitHub may have taken it although the answer never came
            const there = (await this.github.all(repo, `/pulls/${request.number}/reviews`)).find((r) => r.user?.type === 'Bot' && r.commit_id === request.head && isOwnReview(r.body ?? '') && Date.parse(r.submitted_at) >= request.startedAt);
            if (there) return there.html_url;
        }
        const send = (b, c) => this.github.call('POST', repo, `/pulls/${request.number}/reviews`, { commit_id: request.head, event: 'COMMENT', body: b.slice(0, MOST_TEXT), comments: c });
        try {
            return (await send(body, comments)).html_url;
        } catch (err) {
            if (err.status !== 422 || !comments.length) throw err;
            this.log(`#${request.number}: GitHub refused the comments on lines, posting them in the text`);
            return (await send(`${body}\n\n${comments.map((c) => `**\`${c.path}:${c.line}\`** ${c.body}`).join('\n\n')}`, [])).html_url;
        }
    }

    async reportSafety(request, safety) {
        if (safety?.level !== 'suspected') return;
        (this.state.notices ??= []).push({
            title: `Please look at pull request #${request.number} before anything runs`,
            body: `${request.url}\n\n${asPlainText(hideSecrets(`This was not mentioned on the pull request.${request.prSource === 'external' ? ' Do not let CI run on it before you have looked.' : ''}\n\n${safety.concerns.map((c, i) => `${i + 1}. \`${c.file}:${c.line}\` ${c.whatItDoes} (confidence: ${c.confidence})${c.honestExplanation ? `\n   It could be innocent: ${c.honestExplanation}` : ''}`).join('\n')}`))}`,
        });
        await this.sendNotices();
    }

    /** A safety notice that could not be sent stays in the state and is tried again in every round. */
    async sendNotices() {
        const left = [];
        for (const notice of this.state.notices ?? []) {
            try { await this.write('POST', this.config.alertsRepo, '/issues', notice); } catch (err) {
                this.log(`SAFETY NOTICE NOT SENT, trying again in the next round: "${notice.title}": ${err.message}`);
                left.push(notice);
            }
        }
        this.state.notices = left;
    }

    async alert(title, text, kind = null) {
        try {
            if (kind && this.state[kind]) { this.state[kind].count += 1; return; } // one open notice is enough
            const body = clean(hideSecrets(text));
            const issue = await this.write('POST', this.config.alertsRepo, '/issues', { title, body });
            if (kind) this.state[kind] = { issue: issue.number, count: 1 };
        } catch (err) { this.log(`could not send a notice: ${err.message}`); }
    }

    async recovered() {
        if (!this.state.health) return;
        const { issue, count } = this.state.health;
        delete this.state.health;
        try {
            await this.write('POST', this.config.alertsRepo, `/issues/${issue}/comments`, { body: `Reviews work again. ${count} did not finish.` });
            await this.write('PATCH', this.config.alertsRepo, `/issues/${issue}`, { state: 'closed' });
        } catch (err) { this.log(`could not close the notice: ${err.message}`); }
    }

    async round() {
        await this.sendNotices();
        const over = !this.state.current || await this.finish();
        this.save();
        if (!over) return;
        await this.startNext();
        this.save();
    }

    /** A round that fails again and again, for example because GitHub refuses the key, is told as well. */
    async safeRound() {
        try {
            await this.round();
            this.roundErrors = 0;
        } catch (err) {
            this.roundErrors = (this.roundErrors ?? 0) + 1;
            this.log(`round failed: ${err.message}`);
            if (this.roundErrors === TRIES) await this.alert('The PR reviewer cannot work', `No round has worked ${TRIES} times in a row.\n\nReason: ${err.message}`);
        }
    }
}

if (process.argv[2] && path.basename(process.argv[1] ?? '') === 'watch.mjs') {
    const config = readConfig(process.argv[2], ['requestsDir', 'postedDir', 'askDir']);
    const watcher = new Watcher({ config, github: new GitHub(config.github) });
    console.log(`watching ${config.repo} (${config.mode})`);
    for (;;) {
        await watcher.safeRound();
        await sleep(config.pollSeconds * 1000);
    }
}
