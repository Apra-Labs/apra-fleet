#!/usr/bin/env node
// The scheduled sweep of macos-capacity-retry.yml: for each watched nightly,
// re-run the failed jobs of its newest scheduled run on main when
// capacity-retry.mjs's sweepCandidate() and decide() both allow it.
//
// Usage (GH_REPO and GH_TOKEN in the environment):
//   node scripts/ci/nightly-sweep.mjs <workflow file>...
// Exits 1 when a workflow could not be read or re-run; the others still are.
import { pathToFileURL } from 'node:url';
import { decide, sweepCandidate, SWEEP_MAX_ATTEMPTS } from './capacity-retry.mjs';
import { realGh, getJson, attemptJobs } from './gh-api.mjs';

/** @returns {boolean} true when every workflow was read and every re-run accepted */
export function sweep({ gh, repo, workflows, now = Date.now, log = console.log }) {
  const candidate = (wf) =>
    sweepCandidate(getJson(gh, `repos/${repo}/actions/workflows/${wf}/runs?branch=main&per_page=50`).workflow_runs, now());
  let ok = true;
  for (const wf of workflows) {
    log(`== ${wf}`);
    try {
      const { run, reason } = candidate(wf);
      log(reason);
      if (!run) continue;
      const jobs = attemptJobs(gh, repo, run.id, run.run_attempt);
      const answer = decide(jobs, run.run_attempt, SWEEP_MAX_ATTEMPTS);
      log(`rerun=${answer.rerun}: ${answer.reason}`);
      if (!answer.rerun) continue;
      // Look again right before the re-run: a new run may have started.
      const again = candidate(wf).run;
      if (again?.id !== run.id || again.run_attempt !== run.run_attempt) {
        log(`Not re-running ${run.id}: the runs of ${wf} changed.`);
        continue;
      }
      gh(['run', 'rerun', String(run.id), '--failed']);
      log(`Requested a re-run of the failed jobs of run ${run.id} (after attempt ${run.run_attempt}).`);
    } catch (err) {
      log(`::error::${wf}: ${err.message}`);
      ok = false;
    }
  }
  return ok;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const ok = sweep({ gh: realGh, repo: process.env.GH_REPO, workflows: process.argv.slice(2) });
  process.exitCode = ok ? 0 : 1;
}
