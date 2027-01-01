import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
// @ts-expect-error plain .mjs module
import { checkRelease, main } from '../scripts/ci/check-release-regression.mjs';

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const run = (over: Record<string, unknown>) => ({
  id: 1, run_number: 1, head_sha: SHA, status: 'completed', conclusion: 'success',
  created_at: '2027-01-01T00:00:00Z', html_url: 'https://example.test/run/1', ...over,
});
const ghWith = (runs: unknown[]) => (args: string[]) => {
  expect(args[0]).toBe('api');
  expect(args[1]).toContain('/actions/workflows/regression.yml/runs');
  expect(args[1]).toContain(`head_sha=${SHA}`);
  return JSON.stringify({ workflow_runs: runs });
};
const check = (runs: unknown[]) => checkRelease({ gh: ghWith(runs), repo: 'o/r', sha: SHA });

function expectRefusal(r: { ok: boolean; message: string }, runNeedle: string, statusNeedle: string) {
  expect(r.ok).toBe(false);
  expect(r.message).toContain(SHA);
  expect(r.message).toContain(runNeedle);
  expect(r.message).toContain(statusNeedle);
  expect(r.message).toContain('gh workflow run regression.yml');
  expect(r.message).toContain('re-run the release');
}

describe('check-release-regression', () => {
  it('passes when the latest run for the commit is green', () => {
    const r = check([run({ id: 7 })]);
    expect(r.ok).toBe(true);
    expect(r.message).toContain('7');
  });

  it.each(['failure', 'cancelled', 'timed_out'])('refuses a latest %s run even when an older run was green', (conclusion) => {
    const r = check([
      run({ id: 1, created_at: '2027-01-01T00:00:00Z', conclusion: 'success' }),
      run({ id: 2, run_number: 2, created_at: '2027-01-02T00:00:00Z', conclusion }),
    ]);
    expectRefusal(r, 'run 2', conclusion);
  });

  it('picks the newest by created_at, not the first entry', () => {
    const r = check([
      run({ id: 2, created_at: '2027-01-02T00:00:00Z', conclusion: 'failure' }),
      run({ id: 1, created_at: '2027-01-01T00:00:00Z', conclusion: 'success' }),
    ]);
    expectRefusal(r, 'run 2', 'failure');
  });

  it('refuses when no run exists for the commit', () => {
    expectRefusal(check([]), 'none found', 'no regression.yml run');
  });

  it.each(['queued', 'in_progress'])('refuses a latest run that is %s', (status) => {
    expectRefusal(check([run({ id: 3, status, conclusion: null })]), 'run 3', status);
  });

  it('refuses when only runs for other commits exist', () => {
    expectRefusal(check([run({ id: 9, head_sha: OTHER })]), 'none found', 'no regression.yml run');
  });

  it('main exits 0 on green, 1 on red, 2 on missing arguments', () => {
    const quiet = { log: () => {}, error: () => {} };
    expect(main({ gh: ghWith([run({})]), argv: ['o/r', SHA], ...quiet })).toBe(0);
    expect(main({ gh: ghWith([run({ conclusion: 'failure' })]), argv: ['o/r', SHA], ...quiet })).toBe(1);
    expect(main({ gh: ghWith([]), argv: [], ...quiet })).toBe(2);
  });
});

describe('release regression gate workflow shape', () => {
  const wf = (f: string) => fs.readFileSync(path.join(process.cwd(), '.github', 'workflows', f), 'utf-8');
  const ci = wf('ci.yml');
  const section = (name: string) => ci.match(new RegExp(`\\n  ${name}:[\\s\\S]*?(?=\\n  [a-z][a-z-]*:\\n|$)`))?.[0] ?? '';

  it('the gate job is gated exactly like the release job and runs the script with actions: read', () => {
    const gate = section('release-regression-gate');
    const cond = "if: startsWith(github.ref, 'refs/tags/v') && !contains(github.ref, '_')";
    expect(gate).toContain(cond);
    expect(section('release')).toContain(cond);
    expect(gate).toMatch(/permissions:[\s\S]*actions:\s*read/);
    expect(gate).toContain('GH_TOKEN');
    expect(gate).toContain('scripts/ci/check-release-regression.mjs');
    expect(gate).toContain('$GITHUB_SHA');
  });

  it('release and npm-publish need the gate', () => {
    expect(section('release')).toMatch(/needs:\s*\[[^\]]*release-regression-gate/);
    expect(section('npm-publish')).toMatch(/needs:\s*\[[^\]]*release-regression-gate/);
  });

  it('no other job needs the gate (pull request, main and prerelease runs are not gated)', () => {
    const needing = [...ci.matchAll(/\n  ([a-z][a-z-]*):\n/g)].map(m => m[1])
      .filter(j => j !== 'release-regression-gate' && /needs:[^\n]*release-regression-gate/.test(section(j)));
    expect(needing.sort()).toEqual(['npm-publish', 'release']);
  });

  it('npm-publish-tag.yml runs the same check on the tag commit before publishing', () => {
    const t = wf('npm-publish-tag.yml');
    const check = t.indexOf('check-release-regression.mjs');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(t.indexOf('Publish to npm'));
    // Both files of the script come from the workflow's commit, not from the (maybe older) tag.
    expect(t).not.toContain('node scripts/ci/check-release-regression.mjs');
    expect(t).toContain('git show "$GITHUB_WORKFLOW_SHA:scripts/ci/$f" > "$RUNNER_TEMP/gate/$f"');
    const files = /for f in (.*); do/.exec(t)![1].split(' ');
    const dir = path.join(process.cwd(), 'scripts', 'ci');
    for (const f of files) {
      for (const m of fs.readFileSync(path.join(dir, f), 'utf-8').matchAll(/from '\.\/([^']+)'/g)) expect(files).toContain(m[1]);
    }
    expect(files).toContain('check-release-regression.mjs');
    expect(t).toMatch(/actions:\s*read/);
  });

  it('the release playbook states the gate', () => {
    const md = fs.readFileSync(path.join(process.cwd(), 'docs', 'release-playbook.md'), 'utf-8');
    expect(md).toContain('gh workflow run regression.yml --ref main');
    expect(md).toContain('regression.yml');
  });
});
