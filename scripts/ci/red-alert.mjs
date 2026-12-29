#!/usr/bin/env node
// The red-alert job of main-guard.yml: reads a nightly's red streak and opens
// or updates its one main-red issue with one alert comment per streak. The
// streak and the text are main-guard-route.mjs's redStreak() and redAlert().
//
// Usage, with the job's environment (GH_REPO, GH_TOKEN, WORKFLOW_ID,
// WORKFLOW_NAME, RUN_ID, RUN_ATTEMPT, RUN_CREATED_AT, RUN_URL, CONCLUSION,
// ISSUE_MARKER, MARKER_AUTHOR, NOTIFY):
//   node scripts/ci/red-alert.mjs
import { pathToFileURL } from 'node:url';
import { redStreak, redAlert, ALERT_HISTORY } from './main-guard-route.mjs';
import { realGh, getJson, paged, attemptJobs } from './gh-api.mjs';

const green = (run) => ['success', 'skipped', 'neutral'].includes(run.conclusion);
const ALERT = '<!-- main-guard:red-alert ';

export function alert({ gh, env, now = Date.now, log = console.log }) {
  const repo = env.GH_REPO;
  const runs = `repos/${repo}/actions/workflows/${env.WORKFLOW_ID}/runs?branch=main`;
  const newer = getJson(gh, `${runs}&status=success&per_page=20`).workflow_runs.find((r) => r.created_at > env.RUN_CREATED_AT);
  if (newer) return log(`A newer run already succeeded: ${newer.html_url}`);

  // The red streak: this run and the scheduled runs before it, back to the last
  // one that did not end red. Jobs are read for the newest ALERT_HISTORY only.
  const before = (all) => all.filter((r) => r.created_at < env.RUN_CREATED_AT).sort((a, b) => b.created_at.localeCompare(a.created_at));
  const earlier = before(paged(gh, `${runs}&event=schedule&status=completed`, 'workflow_runs', (all) => before(all).some(green)));
  const end = earlier.findIndex(green);
  const red = [
    { id: Number(env.RUN_ID), created_at: env.RUN_CREATED_AT, conclusion: env.CONCLUSION, html_url: env.RUN_URL, run_attempt: Number(env.RUN_ATTEMPT) },
    ...(end < 0 ? earlier : earlier.slice(0, end)),
  ];
  const withJobs = (r) => ({ id: r.id, created_at: r.created_at, conclusion: r.conclusion, url: r.html_url, jobs: attemptJobs(gh, repo, r.id, r.run_attempt) });
  const history = red.slice(0, ALERT_HISTORY).map(withJobs);

  // The same one-open-issue rule and hidden marker as claim, so green closes it.
  const mine = (x) => x.user?.login === env.MARKER_AUTHOR;
  const issue = paged(gh, `repos/${repo}/issues?labels=main-red&state=open&sort=created&direction=asc`).find(
    (i) => !i.pull_request && mine(i) && (i.body ?? '').includes(env.ISSUE_MARKER),
  )?.number;
  // An open issue means no green since, so its alert is this streak's: edit it.
  // If claim's streak alert already mentioned someone there, mention no one.
  let found;
  let notify = env.NOTIFY ?? '';
  if (issue) {
    const comments = paged(gh, `repos/${repo}/issues/${issue}/comments`).filter(mine);
    found = comments.find((c) => c.body.startsWith(ALERT))?.id;
    if (comments.some((c) => c.body.startsWith('<!-- main-guard:streak-alert'))) notify = '';
  }

  const streak = redStreak(history, red.slice(ALERT_HISTORY));
  const text = redAlert(streak, { workflow: env.WORKFLOW_NAME, runUrl: env.RUN_URL, notify, now: now() });
  if (!text) return log('No red streak; nothing to alert.');
  if (found) {
    gh(['api', '-X', 'PATCH', `repos/${repo}/issues/comments/${found}`, '-f', `body=${text}`]);
    return log(`Updated the alert on #${issue}.`);
  }
  let number = issue;
  if (!number) {
    // Already alerted on an issue someone has since closed: stay quiet.
    const marker = text.slice(0, text.indexOf('\n'));
    const seen = paged(gh, `repos/${repo}/issues/comments?since=${streak.since}T00:00:00Z`).some((c) => mine(c) && c.body.startsWith(marker));
    if (seen) return log('This streak was already alerted.');
    for (const [name, color, what] of [
      ['main-red', 'B60205', 'CI on main is red (tracked by main-guard)'],
      ['nightly', '5319E7', 'main-guard: a nightly workflow on main is red'],
    ]) {
      try {
        gh(['label', 'create', name, '--color', color, '--description', what]);
      } catch {
        // It exists.
      }
    }
    const body = `${env.ISSUE_MARKER}\nNightly workflow \`${env.WORKFLOW_NAME}\` stays red on its scheduled runs on main and no autofix agent is dispatched for it; see the comment below.\n\nClaim protocol: docs/main-ci-autofix.md.\n`;
    number = JSON.parse(
      gh(['api', `repos/${repo}/issues`, '-f', `title=nightly red: ${env.WORKFLOW_NAME}`, '-f', 'labels[]=main-red', '-f', 'labels[]=nightly', '-f', `body=${body}`]),
    ).number;
    log(`Opened main-red issue #${number} for ${env.WORKFLOW_NAME}`);
  }
  gh(['api', `repos/${repo}/issues/${number}/comments`, '-f', `body=${text}`]);
  return log(`Posted the alert on #${number}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) alert({ gh: realGh, env: process.env });
