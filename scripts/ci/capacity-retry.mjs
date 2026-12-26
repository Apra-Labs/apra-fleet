#!/usr/bin/env node
// Decides whether a finished workflow run was lost to macOS runner capacity
// and should have its failed jobs re-run (macos-capacity-retry.yml), at once
// after a run completes and again later by its scheduled sweep of the watched
// nightlies. decide() and sweepCandidate() are pure so they are unit-testable
// (tests/capacity-retry.test.ts).
//
// Re-run only when at least one macOS job was cancelled before any of its
// steps started (no runner picked it up), and every other job that did not
// succeed is either such a job or a required-check aggregator
// (build-and-test (<os>)), which fails only because a job it needs did not
// succeed. A job that failed, timed out, or was cancelled after a step started
// (a test step included) is never re-run, so a real failure always stays red.
// isBad() and isReal() are the one statement of those rules; main-guard-route.mjs
// uses them too. A job cancelled in a run or attempt that itself concluded
// cancelled was cut short, not failed: callers mark such jobs with markCut().
// (A job timeout also cancels the job, so a cancel alone proves nothing.)
//
// The sweep passes every attempt's jobs (filter=all). For a job lost now, the
// newest attempt in which it ran to a verdict decides: if it failed there the
// job is not re-run, if it passed there it is.
//
// The sweep (nightly-sweep.mjs) looks only at the newest scheduled run of a
// nightly on main, and only when that run failed, has been idle for
// SWEEP_MIN_IDLE_HOURS (so the immediate retries have acted and re-runs are
// hours apart), is younger than SWEEP_MAX_AGE_HOURS (so a stale night is left
// alone), and no run of that workflow on main, of any event, is queued, pending
// or running. A re-run can still be going when the next night starts:
// regression.yml's scheduled runs do not cancel one another, so the new one
// waits for it.
//
// Usage:
//   gh api --paginate repos/O/R/actions/runs/ID/jobs?filter=latest --jq '.jobs[]' \
//     | jq -s . | node scripts/ci/capacity-retry.mjs --attempt N [--max-attempts M]
// Prints the reason and writes rerun=true|false to $GITHUB_OUTPUT when set.
import { readFileSync, appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Attempts a run may reach through immediate capacity re-runs (attempt 1 + 2). */
export const MAX_ATTEMPTS = 3;

/** Attempts a nightly may reach through the sweep's spaced re-runs. */
export const SWEEP_MAX_ATTEMPTS = 6;
export const SWEEP_MIN_IDLE_HOURS = 2;
export const SWEEP_MAX_AGE_HOURS = 20;
/** The sweep's cron in macos-capacity-retry.yml (UTC). */
export const SWEEP_TICK_HOURS = [0, 3, 15, 18, 21];
export const SWEEP_TICK_MINUTE = 37;

/**
 * True when a sweep tick falls where the sweep would still re-run a run created
 * at `createdAt` that finishes now: after the idle time, before it is too old.
 */
export function sweepTickAhead(createdAt, now) {
  const from = now + SWEEP_MIN_IDLE_HOURS * 3_600_000;
  const until = Date.parse(createdAt) + SWEEP_MAX_AGE_HOURS * 3_600_000;
  const day = new Date(from).setUTCHours(0, 0, 0, 0);
  return [0, 1].some((d) =>
    SWEEP_TICK_HOURS.some((h) => {
      const tick = day + d * 86_400_000 + (h * 60 + SWEEP_TICK_MINUTE) * 60_000;
      return tick >= from && tick < until;
    }),
  );
}

/** ci.yml's required-check aggregators: they run no tests of their own. */
export const AGGREGATOR = /^build-and-test \(/;

/** True when the job never started a step. */
export function neverStarted(job) {
  return (job.steps ?? []).every((s) => s.status === 'queued' || s.status === 'pending' || s.status === 'waiting');
}

/** True when the job asked for a macOS runner. */
export function onMacos(job) {
  return (job.labels ?? []).some((l) => String(l).toLowerCase().startsWith('macos'));
}

/** A macOS job cancelled before any step started: lost to runner capacity. */
export function capacityLost(job) {
  return job.conclusion === 'cancelled' && onMacos(job) && neverStarted(job);
}

/** True when a job did not end well (failure, cancelled, timed_out, ...). */
export function isBad(job) {
  return job.conclusion !== 'success' && job.conclusion !== 'skipped' && job.conclusion !== 'neutral';
}

/**
 * A bad job that is a failure of its own: not capacity loss, not an aggregator
 * that failed because of another job, not a job a run's cancel cut short.
 */
export function isReal(job) {
  if (!isBad(job) || capacityLost(job)) return false;
  if (job.cut && job.conclusion === 'cancelled') return false;
  return !(AGGREGATOR.test(job.name) && job.conclusion === 'failure');
}

/** Marks the jobs of a run or attempt that concluded cancelled. */
export function markCut(jobs, conclusion) {
  return conclusion === 'cancelled' ? jobs.map((j) => ({ ...j, cut: true })) : jobs;
}

/** What one attempt proved about a job: 'pass', 'fail' or null (it did not run to a verdict). */
export function verdict(job) {
  if (job.conclusion === 'success') return 'pass';
  if (!job.conclusion || !isReal(job)) return null;
  return job.conclusion === 'cancelled' && neverStarted(job) ? null : 'fail';
}

/**
 * True when `template`, the unexpanded name of a matrix job skipped as a whole
 * ("x (pass ${{ matrix.pass }})"), stands for the leg `name`.
 */
export function covers(template, name) {
  if (template === name || !template.includes('${{')) return false;
  const parts = template.split(/\$\{\{[^}]*\}\}/).map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${parts.join('.*')}$`).test(name);
}

/** Each job's newest entry, from a list that may span attempts (filter=all). */
export function latestJobs(jobs) {
  const newest = new Map();
  for (const j of jobs) {
    if (!newest.has(j.name) || (j.run_attempt ?? 0) >= (newest.get(j.name).run_attempt ?? 0)) newest.set(j.name, j);
  }
  const all = [...newest.values()];
  // A group skipped in one attempt is superseded by legs a later attempt ran.
  return all.filter((g) => !all.some((leg) => covers(g.name, leg.name) && (leg.run_attempt ?? 0) > (g.run_attempt ?? 0)));
}

/**
 * Jobs lost to capacity now whose newest attempt with a verdict failed: the
 * loss hides a failure that nothing has disproved. Each carries that attempt's
 * entry as `failed`.
 */
export function maskedFailures(jobs) {
  return latestJobs(jobs)
    .filter(capacityLost)
    .flatMap((now) => {
      const proof = jobs
        .filter((j) => j.name === now.name && verdict(j))
        .sort((a, b) => (b.run_attempt ?? 0) - (a.run_attempt ?? 0))[0];
      return proof && verdict(proof) === 'fail' ? [{ ...now, failed: proof }] : [];
    });
}

/**
 * Splits a run's unsuccessful jobs into capacity losses and real failures (a
 * failed aggregator is neither). `only`: something was lost to capacity and
 * nothing else is wrong with the run.
 */
export function classify(jobs) {
  const bad = jobs.filter(isBad);
  const lost = bad.filter(capacityLost);
  const real = bad.filter(isReal);
  return { lost, real, only: lost.length > 0 && real.length === 0 };
}

/**
 * @param {Array<{name: string, conclusion: string|null, labels?: string[], steps?: Array<{status: string}>}>} jobs
 * @param {number} attempt the finished run's run_attempt
 * @param {number} [maxAttempts]
 * @returns {{rerun: boolean, reason: string}}
 */
export function decide(jobs, attempt, maxAttempts = MAX_ATTEMPTS) {
  if (!(attempt >= 1)) return { rerun: false, reason: `bad attempt ${attempt}` };
  if (attempt >= maxAttempts) return { rerun: false, reason: `attempt ${attempt} is the last (${maxAttempts})` };
  const { lost, real } = classify(latestJobs(jobs));
  const masked = maskedFailures(jobs);
  if (masked.length > 0) {
    return { rerun: false, reason: `a real failure in an earlier attempt: ${masked.map((j) => j.name).join(', ')}` };
  }
  if (lost.length === 0) return { rerun: false, reason: 'no macOS job was cancelled before a step started' };
  if (real.length > 0) {
    return { rerun: false, reason: `a real failure: ${real.map((j) => `${j.name} (${j.conclusion})`).join(', ')}` };
  }
  return { rerun: true, reason: `cancelled before any step ran: ${lost.map((j) => j.name).join(', ')}` };
}

/**
 * The run of one nightly that the sweep may re-run, before its jobs are read.
 * @param {Array<{id: number, event: string, status: string, conclusion: string|null, run_attempt: number, created_at: string, updated_at: string}>} runs
 *   the workflow's runs on main, every event
 * @param {number} now epoch milliseconds
 * @returns {{run: object|null, reason: string}}
 */
export function sweepCandidate(runs, now) {
  const no = (reason) => ({ run: null, reason });
  const active = runs.find((r) => r.status !== 'completed');
  if (active) return no(`run ${active.id} is ${active.status}; a re-run could cancel or double it`);
  const run = runs
    .filter((r) => r.event === 'schedule')
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
  if (!run) return no('no scheduled run');
  // A cancel by a person or by concurrency leaves queued macOS jobs that look
  // like capacity loss; such a run concludes cancelled, not failure.
  if (run.conclusion !== 'failure') return no(`newest scheduled run ${run.id} is ${run.conclusion}`);
  const hours = (t) => (now - Date.parse(t)) / 3_600_000;
  if (!(hours(run.updated_at) >= SWEEP_MIN_IDLE_HOURS)) return no(`run ${run.id} finished less than ${SWEEP_MIN_IDLE_HOURS}h ago`);
  if (!(hours(run.created_at) < SWEEP_MAX_AGE_HOURS)) return no(`run ${run.id} is older than ${SWEEP_MAX_AGE_HOURS}h`);
  return { run, reason: `run ${run.id}, attempt ${run.run_attempt}` };
}

function arg(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

function main() {
  const attempt = Number(arg('--attempt') ?? NaN);
  const jobs = JSON.parse(readFileSync(0, 'utf8'));
  const { rerun, reason } = decide(jobs, attempt, Number(arg('--max-attempts') ?? MAX_ATTEMPTS));
  console.log(`rerun=${rerun}: ${reason}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `rerun=${rerun}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
