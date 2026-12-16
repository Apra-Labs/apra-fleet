#!/usr/bin/env node
// Decides whether a finished workflow run was lost to macOS runner capacity
// and should have its failed jobs re-run (macos-capacity-retry.yml). decide()
// is pure so it is unit-testable (tests/capacity-retry.test.ts).
//
// Re-run only when at least one macOS job was cancelled before any of its
// steps started (no runner picked it up), and every other job that did not
// succeed is either such a job or a required-check aggregator
// (build-and-test (<os>)), which fails only because a job it needs did not
// succeed. A job that failed, timed out, or was cancelled after a step started
// (a test step included) is never re-run, so a real failure always stays red.
//
// Usage:
//   gh api --paginate repos/O/R/actions/runs/ID/jobs?filter=latest --jq '.jobs[]' \
//     | jq -s . | node scripts/ci/capacity-retry.mjs --attempt N
// Prints the reason and writes rerun=true|false to $GITHUB_OUTPUT when set.
import { readFileSync, appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Attempts a run may reach through capacity re-runs (attempt 1 + 2 re-runs). */
export const MAX_ATTEMPTS = 3;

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

/**
 * @param {Array<{name: string, conclusion: string|null, labels?: string[], steps?: Array<{status: string}>}>} jobs
 * @param {number} attempt the finished run's run_attempt
 * @returns {{rerun: boolean, reason: string}}
 */
export function decide(jobs, attempt) {
  if (!(attempt >= 1)) return { rerun: false, reason: `bad attempt ${attempt}` };
  if (attempt >= MAX_ATTEMPTS) return { rerun: false, reason: `attempt ${attempt} is the last (${MAX_ATTEMPTS})` };
  const bad = jobs.filter((j) => j.conclusion !== 'success' && j.conclusion !== 'skipped' && j.conclusion !== 'neutral');
  const lost = bad.filter(capacityLost);
  if (lost.length === 0) return { rerun: false, reason: 'no macOS job was cancelled before a step started' };
  const real = bad.filter((j) => !capacityLost(j) && !(AGGREGATOR.test(j.name) && j.conclusion === 'failure'));
  if (real.length > 0) {
    return { rerun: false, reason: `a real failure: ${real.map((j) => `${j.name} (${j.conclusion})`).join(', ')}` };
  }
  return { rerun: true, reason: `cancelled before any step ran: ${lost.map((j) => j.name).join(', ')}` };
}

function main() {
  const i = process.argv.indexOf('--attempt');
  const attempt = Number(i === -1 ? NaN : process.argv[i + 1]);
  const jobs = JSON.parse(readFileSync(0, 'utf8'));
  const { rerun, reason } = decide(jobs, attempt);
  console.log(`rerun=${rerun}: ${reason}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `rerun=${rerun}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
