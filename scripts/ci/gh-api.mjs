// The gh calls shared by nightly-sweep.mjs and red-alert.mjs. Both take `gh`
// as a function (arguments in, stdout out) so tests can stub it.
import { execFileSync } from 'node:child_process';

export const realGh = (args) =>
  execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

/** Reads are tried this often, `pauseMs` longer each time. Writes are never repeated. */
export const retry = { tries: 3, pauseMs: 2000 };
const TRANSIENT = /HTTP 50[234]|timeout|timed out|ETIMEDOUT|ECONNRESET|EAI_AGAIN|connection (reset|refused)|error connecting|unexpected EOF/i;

export function getJson(gh, url) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return JSON.parse(gh(['api', url]));
    } catch (err) {
      if (attempt >= retry.tries || !TRANSIENT.test(`${err.stderr ?? ''} ${err.message}`)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * retry.pauseMs);
    }
  }
}

// 100 jobs of every attempt (filter=all) of a run with several attempts is a
// request GitHub answers with 502 each time; 50 it answers.
export const PAGE_SIZE = 50;

/** Pages of a list endpoint, until `done(items)` or the last one. `key`: the array's field, if wrapped. */
export function paged(gh, url, key, done = () => false) {
  const items = [];
  for (let page = 1; page <= 20; page += 1) {
    const body = getJson(gh, `${url}${url.includes('?') ? '&' : '?'}per_page=${PAGE_SIZE}&page=${page}`);
    const got = key ? body[key] : body;
    items.push(...got);
    if (got.length < PAGE_SIZE || done(items)) break;
  }
  return items;
}

/** Every attempt's jobs of a run, up to `lastAttempt`. */
export function attemptJobs(gh, repo, runId, lastAttempt) {
  return paged(gh, `repos/${repo}/actions/runs/${runId}/jobs?filter=all`, 'jobs').filter((j) => !(j.run_attempt > lastAttempt));
}
