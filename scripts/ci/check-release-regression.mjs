#!/usr/bin/env node
// Release gate: a stable release publishes only when the most recent
// regression.yml run for the exact release commit completed with success.
//
// Usage: node scripts/ci/check-release-regression.mjs <owner/repo> <sha>
// (GH_TOKEN in the environment; the job needs `actions: read`.)
import { pathToFileURL } from 'node:url';
import { realGh, getJson } from './gh-api.mjs';

export const WORKFLOW_FILE = 'regression.yml';

const howToProceed = (repo, sha) =>
  `To proceed: run the regression workflow on that commit (gh workflow run ${WORKFLOW_FILE} --repo ${repo} --ref <branch at ${sha}>), ` +
  `wait until the run for ${sha} is green, then re-run the release.`;

/** Newest run first: by created_at, then run_number. */
const newest = (a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? '') || (b.run_number ?? 0) - (a.run_number ?? 0);

/** { ok, message } for the latest regression.yml run whose head_sha is exactly `sha`. */
export function checkRelease({ gh, repo, sha }) {
  const body = getJson(gh, `repos/${repo}/actions/workflows/${WORKFLOW_FILE}/runs?head_sha=${sha}&per_page=100`);
  const latest = (body.workflow_runs ?? []).filter((r) => r.head_sha === sha).sort(newest)[0];
  if (!latest) {
    return { ok: false, message: `Release refused: no ${WORKFLOW_FILE} run found for commit ${sha} (run: none found). ${howToProceed(repo, sha)}` };
  }
  const where = `run ${latest.id}${latest.html_url ? ` (${latest.html_url})` : ''}`;
  if (latest.status !== 'completed') {
    return { ok: false, message: `Release refused: the latest ${WORKFLOW_FILE} run for commit ${sha}, ${where}, is not finished (status ${latest.status}, conclusion ${latest.conclusion ?? 'none'}). ${howToProceed(repo, sha)}` };
  }
  if (latest.conclusion !== 'success') {
    return { ok: false, message: `Release refused: the latest ${WORKFLOW_FILE} run for commit ${sha}, ${where}, is not green (status ${latest.status}, conclusion ${latest.conclusion}). ${howToProceed(repo, sha)}` };
  }
  return { ok: true, message: `Regression gate passed: ${WORKFLOW_FILE} ${where} succeeded for commit ${sha}.` };
}

export function main({ gh = realGh, argv = process.argv.slice(2), log = console.log, error = console.error } = {}) {
  const [repo, sha] = argv;
  if (!repo || !sha) {
    error('Usage: check-release-regression.mjs <owner/repo> <sha>');
    return 2;
  }
  const { ok, message } = checkRelease({ gh, repo, sha });
  (ok ? log : error)(ok ? message : `::error::${message}`);
  return ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
