#!/usr/bin/env node
// Decides whether a finished workflow run was lost to runner capacity and
// should be re-run (macos-arm-nightly-retry.yml). decide() is pure so it is
// unit-testable (tests/capacity-retry.test.ts).
//
// Re-run only when every job that did not succeed was cancelled before any of
// its steps started: no runner ever picked it up. A job that failed, timed out,
// or was cancelled after a step started (a test step included) is never
// re-run, so a real test failure always stays red.
//
// Usage:
//   gh api --paginate repos/O/R/actions/runs/ID/jobs?filter=latest --jq '.jobs[]' \
//     | jq -s . | node scripts/ci/capacity-retry.mjs --attempt N
// Prints the reason and writes rerun=true|false to $GITHUB_OUTPUT when set.
import { readFileSync, appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Attempts a run may reach through capacity re-runs (attempt 1 + 2 re-runs). */
export const MAX_ATTEMPTS = 3;

/** True when the job never started a step (no runner picked it up). */
export function neverStarted(job) {
  const steps = job.steps ?? [];
  return steps.every((s) => s.status === 'queued' || s.status === 'pending' || s.status === 'waiting');
}

/**
 * @param {Array<{name: string, conclusion: string|null, steps?: Array<{status: string}>}>} jobs
 * @param {number} attempt the finished run's run_attempt
 * @returns {{rerun: boolean, reason: string}}
 */
export function decide(jobs, attempt) {
  if (!(attempt >= 1)) return { rerun: false, reason: `bad attempt ${attempt}` };
  if (attempt >= MAX_ATTEMPTS) return { rerun: false, reason: `attempt ${attempt} is the last (${MAX_ATTEMPTS})` };
  const bad = jobs.filter((j) => j.conclusion !== 'success' && j.conclusion !== 'skipped' && j.conclusion !== 'neutral');
  if (bad.length === 0) return { rerun: false, reason: 'no job failed or was cancelled' };
  const real = bad.filter((j) => j.conclusion !== 'cancelled' || !neverStarted(j));
  if (real.length > 0) {
    return { rerun: false, reason: `not a capacity loss: ${real.map((j) => `${j.name} (${j.conclusion})`).join(', ')}` };
  }
  return { rerun: true, reason: `cancelled before any step ran: ${bad.map((j) => j.name).join(', ')}` };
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
