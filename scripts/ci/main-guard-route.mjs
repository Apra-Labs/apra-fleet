#!/usr/bin/env node
// Decides what main-guard.yml does with a finished, failed run on main of
// "CI - Build & Test" (push) or of a watched nightly (schedule): nothing, one
// re-run of the failed jobs, dispatch the autofix agent (and on which
// GitHub-hosted runner), or alert that a nightly stays red. decide(),
// previousScheduledRun(), streakLength(), redStreak() and redAlert() are pure
// so they are unit-testable (tests/main-guard-route.test.ts).
//
// Rules:
// - A job lost to macOS runner capacity (cancelled before any step started)
//   or a failed build-and-test (<os>) aggregator is not a code failure. The
//   same definitions as macos-capacity-retry.yml (scripts/ci/capacity-retry.mjs),
//   which owns re-runs for capacity loss; a run whose only problems are those
//   is never re-run or dispatched here.
// - A nightly red for 2 or more consecutive scheduled runs always ends in a
//   dispatch or an alert, whatever the mix of causes: where this would do
//   nothing and no immediate re-run is pending, it raises red-alert. No agent,
//   nothing counted against the caps.
// - A scheduled run that did not conclude failure (cancelled, timed_out, ...)
//   is never re-run or dispatched; it can only raise that alert.
// - regression-macos-retry.yml re-runs a first attempt of REGRESSION_WORKFLOW
//   whose failed jobs all ran on macOS; such a run is not re-run here too.
// - A scheduled (nightly) run whose real failure also failed for real in that
//   workflow's previous scheduled run on main is dispatched at once: it is
//   not a flake.
// - Otherwise a real failure is re-run once first (flakes). Real failures that
//   also failed for real in the previous attempt are dispatched to the agent.
//   No more than MAX_RERUN_ATTEMPT attempts are re-run here.
// - The agent runs on the runner label of a failed job: Linux first (most
//   failures are platform-independent and Linux is the cheapest), then
//   Windows, then macOS. Only GitHub-hosted labels are used; anything else
//   (self-hosted, missing labels) falls back to ubuntu-latest.
//
// Usage:
//   node scripts/ci/main-guard-route.mjs --attempt N --event E --workflow W [--conclusion C] [--streak S] < input.json
// where input.json is {"jobs": [...], "prevJobs": [...], "prevScheduledJobs": [...]}:
// jobs of GET /repos/O/R/actions/runs/ID/attempts/N/jobs, prevJobs: attempt
// N-1 (or []), prevScheduledJobs: the latest attempt of the workflow's
// previous scheduled run on main (or []). Prints the decision and writes
// action, runner, failed_jobs and reason to $GITHUB_OUTPUT when set.
//
//   node scripts/ci/main-guard-route.mjs runs --run-id ID --created-at T < runs.json
// where runs.json is the workflow_runs array of the workflow's completed
// scheduled runs on main. Writes prev_run_id and streak to $GITHUB_OUTPUT.
//
//   node scripts/ci/main-guard-route.mjs red-alert --workflow W --run-url U [--notify LOGIN] < history.json
// where history.json is the red streak, newest (the current run, with every
// attempt's jobs) first: [{"id", "created_at", "conclusion", "url", "jobs"}].
// Prints the alert comment, or nothing below 2 runs; writes since and
// since_date to $GITHUB_OUTPUT.
import { readFileSync, appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { capacityLost, onMacos, AGGREGATOR, classify, covers, latestJobs, maskedFailures, decide as capacityDecide } from './capacity-retry.mjs';

/** Attempts up to which a real failure may still be re-run once here. */
export const MAX_RERUN_ATTEMPT = 2;

/** Runner used when no failed job names a GitHub-hosted label. */
export const FALLBACK_RUNNER = 'ubuntu-latest';

/** Re-runs of its macOS-only first attempts belong to regression-macos-retry.yml. */
export const REGRESSION_WORKFLOW = 'Regression - install/upgrade proof';

/** The nightly whose capacity losses macos-capacity-retry.yml re-runs at once. */
export const ARM_WORKFLOW = 'macOS Apple silicon - full lane nightly';

/** Scheduled runs the alert reads; a streak that fills them is "at least" that long. */
export const ALERT_HISTORY = 30;

const HOSTED = /^(ubuntu|windows|macos)-[a-z0-9.-]+$/i;
const FAMILY_ORDER = ['ubuntu', 'windows', 'macos'];

/** True when a job did not end well (failure, cancelled, timed_out, ...). */
export function isBad(job) {
  return job.conclusion !== 'success' && job.conclusion !== 'skipped' && job.conclusion !== 'neutral';
}

/** A bad job that is a code failure: not capacity loss, not an aggregator. */
export function isReal(job) {
  if (!isBad(job)) return false;
  if (capacityLost(job)) return false;
  if (AGGREGATOR.test(job.name) && job.conclusion === 'failure') return false;
  return true;
}

/** The GitHub-hosted runner label a job asked for, or null. */
export function hostedLabel(job) {
  const labels = (job.labels ?? []).map((l) => String(l));
  if (labels.some((l) => l.toLowerCase() === 'self-hosted')) return null;
  return labels.find((l) => HOSTED.test(l)) ?? null;
}

/** Runner for the agent: first failed job's hosted label, Linux > Windows > macOS. */
export function pickRunner(realJobs) {
  for (const family of FAMILY_ORDER) {
    for (const job of realJobs) {
      const label = hostedLabel(job);
      if (label && label.toLowerCase().startsWith(family)) return label;
    }
  }
  return FALLBACK_RUNNER;
}

/**
 * @param {{jobs: Array<object>, prevJobs?: Array<object>, prevScheduledJobs?: Array<object>, attempt: number, event?: string, workflow?: string, conclusion?: string, streak?: number}} input
 * @returns {{action: 'none'|'rerun'|'dispatch'|'red-alert', reason: string, runner: string, failedJobs: string[]}}
 */
export function decide({ jobs, prevJobs = [], prevScheduledJobs = [], attempt, event = 'push', workflow = '', conclusion = 'failure', streak = 1 }) {
  const none = (reason) => ({ action: 'none', reason, runner: '', failedJobs: [] });
  if (!(attempt >= 1)) return none(`bad attempt ${attempt}`);
  if (event !== 'push' && event !== 'schedule') return none(`event ${event} is not handled`);
  const bad = jobs.filter(isBad);
  // Another workflow is about to re-run this attempt, which wakes this one again.
  // Both immediate retries act only on a run that concluded failure or cancelled.
  const retryPending =
    (conclusion === 'failure' || conclusion === 'cancelled') &&
    ((workflow === REGRESSION_WORKFLOW && attempt === 1 && bad.length > 0 && bad.every(onMacos)) ||
      (workflow === ARM_WORKFLOW && capacityDecide(jobs, attempt).rerun));
  // Nothing to re-run or dispatch. A nightly that stays red must still be seen.
  const quiet = (reason) =>
    event === 'schedule' && streak >= 2 && !retryPending
      ? { action: 'red-alert', reason: `${reason}; red ${streak} scheduled runs running`, runner: '', failedJobs: [] }
      : none(reason);
  if (conclusion !== 'failure') return quiet(`the run concluded ${conclusion}, which is not routed`);
  if (bad.length === 0) return quiet('no job failed');
  const real = bad.filter(isReal);
  if (real.length === 0) {
    return quiet('only macOS runner capacity loss (and the aggregators it failed); macos-capacity-retry.yml owns re-runs, not a code failure');
  }
  const failedJobs = real.map((j) => j.name);
  const dispatch = (why) => ({ action: 'dispatch', reason: `${why}: ${failedJobs.join(', ')}`, runner: pickRunner(real), failedJobs });
  if (event === 'schedule') {
    const lastNight = new Set(prevScheduledJobs.filter(isReal).map((j) => j.name));
    if (real.some((j) => lastNight.has(j.name))) return dispatch('also failed in the previous scheduled run');
  }
  const prevReal = new Set(prevJobs.filter(isReal).map((j) => j.name));
  const repeated = real.filter((j) => prevReal.has(j.name));
  if (repeated.length === 0 && attempt <= MAX_RERUN_ATTEMPT) {
    if (workflow === REGRESSION_WORKFLOW && attempt === 1 && bad.every(onMacos)) {
      return none('every failed job ran on macOS; regression-macos-retry.yml re-runs this first attempt');
    }
    return { action: 'rerun', reason: `first real failure of: ${failedJobs.join(', ')}; re-running once`, runner: '', failedJobs };
  }
  return dispatch(repeated.length > 0 ? 'failed again after a re-run' : `still failing at attempt ${attempt}`);
}

/** True when a finished run did not end well. */
function runRed(run) {
  return isBad({ conclusion: run.conclusion });
}

/** Earlier runs than the current one, newest first. */
function earlier(runs, current) {
  const at = Date.parse(current.createdAt);
  return runs
    .filter((r) => String(r.id) !== String(current.id) && Date.parse(r.created_at) < at)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

/**
 * The previous scheduled run of the workflow on main, or null.
 * @param {Array<{id: number, created_at: string, conclusion: string|null}>} runs
 * @param {{id: number|string, createdAt: string}} current
 */
export function previousScheduledRun(runs, current) {
  return earlier(runs, current)[0] ?? null;
}

/**
 * Consecutive red scheduled runs ending with (and counting) the current one,
 * which is red by the time main-guard sees it.
 */
export function streakLength(runs, current) {
  let n = 1;
  for (const r of earlier(runs, current)) {
    if (!runRed(r)) break;
    n += 1;
  }
  return n;
}

/**
 * What a red streak of a nightly is made of.
 * @param {Array<{id: number, created_at: string, conclusion: string, url?: string, jobs: Array<object>}>} history
 *   the red scheduled runs, newest first
 */
export function redStreak(history) {
  const length = history.length;
  // A matrix job skipped as a whole keeps its unexpanded name, which stands for
  // every one of its legs.
  const plain = (name) => name.replace(/(, )?[^,()]*\$\{\{[^}]*\}\}/g, '');
  const day = (run) => run.created_at.slice(0, 10);
  // The first run of the unbroken stretch, ending now, that missed this job.
  const since = (name) => {
    let from = day(history[0]);
    for (const run of history) {
      const same = latestJobs(run.jobs).filter((j) => j.name === name || covers(j.name, name) || covers(name, j.name));
      if (same.length === 0 || !same.every((j) => capacityLost(j) || j.conclusion === 'skipped')) break;
      from = day(run);
    }
    return from;
  };
  const listed = (jobs) => jobs.map((j) => ({ name: plain(j.name), since: since(j.name) }));
  // Jobs that failed in their steps and whose re-run then got no Mac.
  const hiddenIn = (run) =>
    maskedFailures(run.jobs).map((now) => {
      const failed = run.jobs.filter((j) => j.name === now.name && isReal(j)).at(-1);
      return { name: now.name, attempt: failed.run_attempt, url: failed.html_url ?? '' };
    });
  const jobs = length > 0 ? history[0].jobs : [];
  const latest = latestJobs(jobs);
  const masked = length > 0 ? hiddenIn(history[0]) : [];
  const hidden = new Set(masked.map((j) => j.name));
  return {
    length,
    id: length > 0 ? history[length - 1].id : null,
    since: length > 0 ? day(history[length - 1]) : '',
    truncated: length >= ALERT_HISTORY,
    conclusion: history[0]?.conclusion ?? '',
    onlyCapacity: history.every((run) => classify(latestJobs(run.jobs)).only && maskedFailures(run.jobs).length === 0),
    notRun: listed(latest.filter((j) => capacityLost(j) && !hidden.has(j.name))),
    // Skipped jobs carry no runner labels, so the name says which are macOS.
    skipped: listed(latest.filter((j) => j.conclusion === 'skipped' && /macos/i.test(j.name))),
    masked,
    other: classify(latest).real.map((j) => ({ name: j.name, conclusion: j.conclusion })),
    earlier: history
      .slice(1)
      .map((run) => ({
        day: day(run),
        url: run.url ?? '',
        names: classify(latestJobs(run.jobs)).real.map((j) => plain(j.name)),
        masked: hiddenIn(run),
      }))
      .filter((run) => run.names.length > 0 || run.masked.length > 0),
  };
}

/** The alert comment for a red streak of 2 or more scheduled runs, else ''. */
export function redAlert(streak, { workflow, runUrl, notify = '' }) {
  if (streak.length < 2) return '';
  const section = (title, items, line) => (items.length > 0 ? ['', title, ...items.map(line)] : []);
  const missed = (j) => `- \`${j.name}\`: first missed in the run of ${j.since}`;
  const failedIn = (j) => `\`${j.name}\`: failed in attempt ${j.attempt} (${j.url})`;
  const earlier = streak.earlier.flatMap((r) => [
    ...r.masked.map((j) => `- ${r.day}: ${failedIn(j)}, and the re-run then got no Mac, so it has not been disproved`),
    ...(r.names.length > 0 ? [`- ${r.day}: ${r.names.map((n) => `\`${n}\``).join(', ')} (${r.url})`] : []),
  ]);
  const count = `${streak.truncated ? 'at least ' : ''}${streak.length} consecutive scheduled runs on main, since ${streak.since}`;
  const headline = streak.onlyCapacity
    ? `GitHub had no Mac free: \`${workflow}\` is red only for that reason in ${count}.`
    : `\`${workflow}\` is red in ${count}. This is not only a Mac shortage: read the whole list below.`;
  return [
    // Names the streak by its first run; main-guard.yml matches this line.
    `<!-- main-guard:red-alert since=${streak.id} -->`,
    `${notify ? `@${notify} ` : ''}${headline}`,
    ...section('**Failed in its steps, and the re-run then got no Mac.** The failure has not been disproved:', streak.masked, (j) => `- ${failedIn(j)}`),
    ...section('GitHub had no Mac free for these jobs, which have not run:', streak.notRun, missed),
    ...section('Skipped because a job they need did not run:', streak.skipped, missed),
    ...section(`Also unsuccessful in the latest run (concluded \`${streak.conclusion}\`):`, streak.other, (j) => `- \`${j.name}\` (${j.conclusion})`),
    ...section('Earlier runs of this streak had failures that were not a shortage:', earlier, (line) => line),
    '',
    `No autofix agent is dispatched for the latest run${streak.onlyCapacity ? ', and no job failed in its steps in the latest attempt of these runs' : ''}. Jobs lost to a shortage are re-run a limited number of times; a green run closes this issue. Latest run: ${runUrl}`,
  ].join('\n');
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

function output(lines) {
  if (!process.env.GITHUB_OUTPUT) return;
  // Each value is a single line: job and workflow names cannot contain newlines.
  appendFileSync(process.env.GITHUB_OUTPUT, lines.map((l) => l.replace(/[\r\n]+/g, ' ')).join('\n') + '\n');
}

function runsMain() {
  const runs = JSON.parse(readFileSync(0, 'utf8'));
  const current = { id: arg('--run-id'), createdAt: arg('--created-at') };
  const prev = previousScheduledRun(Array.isArray(runs) ? runs : [], current);
  const streak = streakLength(Array.isArray(runs) ? runs : [], current);
  console.log(`previous scheduled run: ${prev ? `${prev.id} (${prev.conclusion})` : 'none'}; red streak: ${streak}`);
  output([`prev_run_id=${prev ? prev.id : ''}`, `streak=${streak}`]);
}

function alertMain() {
  const streak = redStreak(JSON.parse(readFileSync(0, 'utf8')));
  const text = redAlert(streak, { workflow: arg('--workflow') ?? '', runUrl: arg('--run-url') ?? '', notify: arg('--notify') ?? '' });
  console.error(`red streak: ${streak.length}`);
  if (text) console.log(text);
  output([`since=${streak.id ?? ''}`, `since_date=${streak.since}`]);
}

function main() {
  if (process.argv[2] === 'runs') return runsMain();
  if (process.argv[2] === 'red-alert') return alertMain();
  const attempt = Number(arg('--attempt') ?? NaN);
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const d = decide({
    jobs: input.jobs ?? [],
    prevJobs: input.prevJobs ?? [],
    prevScheduledJobs: input.prevScheduledJobs ?? [],
    attempt,
    event: arg('--event') ?? 'push',
    workflow: arg('--workflow') ?? '',
    conclusion: arg('--conclusion') ?? 'failure',
    streak: Number(arg('--streak') || 1),
  });
  console.log(`action=${d.action} runner=${d.runner || '-'}: ${d.reason}`);
  output([`action=${d.action}`, `runner=${d.runner}`, `failed_jobs=${d.failedJobs.join(', ')}`, `reason=${d.reason}`]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
