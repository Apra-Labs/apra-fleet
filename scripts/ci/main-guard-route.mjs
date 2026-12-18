#!/usr/bin/env node
// Decides what main-guard.yml does with a finished, failed "CI - Build & Test"
// run on main: nothing, one re-run of the failed jobs, or dispatch the autofix
// agent -- and on which GitHub-hosted runner. decide() is pure so it is
// unit-testable (tests/main-guard-route.test.ts).
//
// Rules:
// - A job lost to macOS runner capacity (cancelled before any step started)
//   or a failed build-and-test (<os>) aggregator is not a code failure. The
//   same definitions as macos-capacity-retry.yml (scripts/ci/capacity-retry.mjs),
//   which owns re-runs for capacity loss; a run whose only problems are those
//   is left alone here, so the two workflows never both re-run one run.
// - A real failure is re-run once first (flakes). Real failures that also
//   failed for real in the previous attempt are dispatched to the agent.
//   No more than MAX_RERUN_ATTEMPT attempts are re-run here.
// - The agent runs on the runner label of a failed job: Linux first (most
//   failures are platform-independent and Linux is the cheapest), then
//   Windows, then macOS. Only GitHub-hosted labels are used; anything else
//   (self-hosted, missing labels) falls back to ubuntu-latest.
//
// Usage:
//   node scripts/ci/main-guard-route.mjs --attempt N < input.json
// where input.json is {"jobs": [...], "prevJobs": [...]} from
// GET /repos/O/R/actions/runs/ID/attempts/N/jobs (prevJobs: attempt N-1, or []).
// Prints the decision and writes action, runner, failed_jobs and reason to
// $GITHUB_OUTPUT when set.
import { readFileSync, appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { capacityLost, AGGREGATOR } from './capacity-retry.mjs';

/** Attempts up to which a real failure may still be re-run once here. */
export const MAX_RERUN_ATTEMPT = 2;

/** Runner used when no failed job names a GitHub-hosted label. */
export const FALLBACK_RUNNER = 'ubuntu-latest';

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
 * @param {{jobs: Array<object>, prevJobs?: Array<object>, attempt: number}} input
 * @returns {{action: 'none'|'rerun'|'dispatch', reason: string, runner: string, failedJobs: string[]}}
 */
export function decide({ jobs, prevJobs = [], attempt }) {
  const none = (reason) => ({ action: 'none', reason, runner: '', failedJobs: [] });
  if (!(attempt >= 1)) return none(`bad attempt ${attempt}`);
  const bad = jobs.filter(isBad);
  if (bad.length === 0) return none('no job failed');
  const real = bad.filter(isReal);
  if (real.length === 0) {
    return none('only macOS runner capacity loss (and the aggregators it failed); macos-capacity-retry.yml owns re-runs, not a code failure');
  }
  const failedJobs = real.map((j) => j.name);
  const prevReal = new Set(prevJobs.filter(isReal).map((j) => j.name));
  const repeated = real.filter((j) => prevReal.has(j.name));
  if (repeated.length === 0 && attempt <= MAX_RERUN_ATTEMPT) {
    return { action: 'rerun', reason: `first real failure of: ${failedJobs.join(', ')}; re-running once`, runner: '', failedJobs };
  }
  const runner = pickRunner(real);
  const why = repeated.length > 0 ? 'failed again after a re-run' : `still failing at attempt ${attempt}`;
  return { action: 'dispatch', reason: `${why}: ${failedJobs.join(', ')}`, runner, failedJobs };
}

function main() {
  const i = process.argv.indexOf('--attempt');
  const attempt = Number(i === -1 ? NaN : process.argv[i + 1]);
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const d = decide({ jobs: input.jobs ?? [], prevJobs: input.prevJobs ?? [], attempt });
  console.log(`action=${d.action} runner=${d.runner || '-'}: ${d.reason}`);
  if (process.env.GITHUB_OUTPUT) {
    // failed_jobs is a single line: job names cannot contain newlines.
    const lines = [`action=${d.action}`, `runner=${d.runner}`, `failed_jobs=${d.failedJobs.join(', ')}`, `reason=${d.reason}`];
    appendFileSync(process.env.GITHUB_OUTPUT, lines.map((l) => l.replace(/[\r\n]+/g, ' ')).join('\n') + '\n');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
