// The gh calls shared by nightly-sweep.mjs and red-alert.mjs. Both take `gh`
// as a function (arguments in, stdout out) so tests can stub it.
import { execFileSync } from 'node:child_process';
import { capacityLost, neverStarted, markCut } from './capacity-retry.mjs';

export const realGh = (args) =>
  execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });

export const getJson = (gh, url) => JSON.parse(gh(['api', url]));

/** Pages of a list endpoint, until `done(items)` or the last one. `key`: the array's field, if wrapped. */
export function paged(gh, url, key, done = () => false) {
  const items = [];
  for (let page = 1; page <= 10; page += 1) {
    const body = getJson(gh, `${url}${url.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    const got = key ? body[key] : body;
    items.push(...got);
    if (got.length < 100 || done(items)) break;
  }
  return items;
}

/**
 * Every attempt's jobs of a run, up to `lastAttempt`, with the jobs of earlier
 * attempts that were cancelled as a whole marked as cut.
 */
export function attemptJobs(gh, repo, runId, lastAttempt) {
  const jobs = paged(gh, `repos/${repo}/actions/runs/${runId}/jobs?filter=all`, 'jobs').filter(
    (j) => !(j.run_attempt > lastAttempt),
  );
  // Only a job cut mid-step needs its attempt's conclusion.
  const doubtful = new Set(
    jobs.filter((j) => j.conclusion === 'cancelled' && !capacityLost(j) && !neverStarted(j) && j.run_attempt < lastAttempt).map((j) => j.run_attempt),
  );
  if (doubtful.size === 0) return jobs;
  const concluded = new Map(
    [...doubtful].map((n) => [n, getJson(gh, `repos/${repo}/actions/runs/${runId}/attempts/${n}`).conclusion]),
  );
  return jobs.map((j) => markCut([j], concluded.get(j.run_attempt))[0]);
}
